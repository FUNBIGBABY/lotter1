"""Metered local suggestions. Guest and temporary messages never enter history."""

import hmac
import re
import secrets
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from dataclasses import asdict, dataclass, field, replace
from typing import Annotated, Literal
from uuid import UUID

from fastapi import FastAPI, Header, Request, Response
from pydantic import AwareDatetime, Field
from starlette.concurrency import run_in_threadpool

from .assistant_models import (RECHECK_NOTICE, SuggestionInput, SuggestionResult, check_current, checked_reply,
                               explain, explain_picks, prepare)
from .assistant_quota import QuotaService, unavailable
from .assistant_references import ReplySigner
from .assistant_runtime import AssistantRuntime, Unbilled
from .intent_plan import PlanCheck, PlanContext, PlanInput, PlanResult, checked_plan
from .models import Failure, Model, Source
from .plan_workflow import Reading
from .service import ApiError, View

QUOTA_PATH = "/api/v1/assistant/quota"
SUGGEST_PATH = "/api/v1/assistant/suggest"
COOKIE = "shicai_assistant_guest"
Key = Annotated[str, Header(alias="Idempotency-Key",
                            pattern=r"^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$")]


Amount = Annotated[int, Field(ge=0, le=2**53 - 1)]


class PersonalSpending(Model):
    """仅真实开奖个人版。金额单位为微元，按北京时间统计，未决预留已从余额扣除。"""

    day_limit: Amount
    day_estimated: Amount
    day_held: Amount
    day_remaining: Amount
    day_attempts: Amount
    month_limit: Amount
    month_estimated: Amount
    month_held: Amount
    month_remaining: Amount
    month_attempts: Amount
    legacy_attempts: Amount
    legacy_estimated: Amount
    legacy_held: Amount
    pending: Amount


class AssistantQuota(Model):
    request_id: UUID
    limit: int | None = Field(description="每日次数上限，个人版为 null")
    remaining: int | None = Field(description="当日剩余次数，个人版为 null")
    pending: int
    resets_at: AwareDatetime
    budget_available: bool
    enabled: bool
    provider: Literal["deepseek"] | None = None
    lifetime_remaining: int | None = Field(default=None, ge=0, description="旧个人试用入口累计剩余尝试次数，跨日不重置")
    spending: PersonalSpending | None = None


class Guests:
    def __init__(self, secret: bytes):
        if not isinstance(secret, bytes) or len(secret) < 32:
            raise ValueError("游客密钥至少需要 32 字节")
        self.secret = secret

    def _sign(self, identity: str) -> str:
        return hmac.digest(self.secret, b"guest-cookie:" + identity.encode(), "sha256").hex()

    def subject(self, request: Request, response: Response | None = None) -> bytes:
        cookie = request.cookies.get(COOKIE, "")
        if (not re.fullmatch(r"[a-f0-9]{64}\.[a-f0-9]{64}", cookie)
                or not hmac.compare_digest(self._sign(cookie[:64]), cookie[65:])):
            if response is None:
                raise ApiError(409, "GUEST_REQUIRED", "请先刷新试用额度，并允许本站使用游客 Cookie")
            identity = secrets.token_hex(32)
            response.set_cookie(COOKIE, identity + "." + self._sign(identity), httponly=True,
                                secure=request.url.scheme == "https", samesite="strict",
                                max_age=7 * 86400, path="/api/v1/assistant")
        else:
            identity = cookie[:64]
        return hmac.digest(self.secret, b"guest-ledger:" + identity.encode(), "sha256")


@dataclass(slots=True)
class _Attempt:
    state: str = "failed"
    charge: int | None = 0

    def dispatch(self):
        self.state, self.charge = "uncertain", None

    def received(self, charge: int):
        self.state, self.charge = "failed", charge


def _request_key(request: Request, key: str) -> UUID:
    if request.query_params or request.headers.getlist("idempotency-key") != [key]:
        raise ApiError(422, "INVALID_QUERY", "请仅提供一个请求编号且不要携带查询参数")
    return UUID(key)


def _local_origin(request: Request) -> bool:
    return (request.url.hostname == "127.0.0.1"
            and request.headers.getlist("origin") == [f"http://{request.url.netloc}"])


@dataclass(frozen=True)
class AssistantService:
    runtime: AssistantRuntime
    load: Callable[[], tuple[View, bool]]
    source: Source
    meter: QuotaService
    references: ReplySigner = field(default_factory=ReplySigner, repr=False)

    def personal_budget(self, request: Request) -> bool:
        if self.runtime.deepseek_budget is None:
            return False
        from .personal_budget import PersonalBudget
        if not isinstance(self.runtime.deepseek_budget, PersonalBudget):
            return False
        if (self.source != "snapshot" or not getattr(request.state, "live_personal", False)
                or self.meter.policy.guest_limit is not None):
            raise unavailable()
        return True

    def remaining(self, request: Request, subject: bytes) -> AssistantQuota:
        usage = asdict(self.meter.usage(subject))
        budget = self.runtime.deepseek_budget
        if budget is not None:
            from .deepseek_budget import BudgetError
            personal = self.personal_budget(request)
            try:
                snapshot = budget.snapshot()
            except BudgetError:
                raise unavailable() from None
            usage["provider"] = "deepseek"
            usage["budget_available"] &= snapshot["can_reserve"]
            if personal:
                usage["spending"] = snapshot["spending"]
            elif usage["limit"] is None:
                usage["lifetime_remaining"] = snapshot["remaining_attempts"]
        return AssistantQuota(request_id=request.state.request_id, enabled=self.runtime.enabled, **usage)

    @asynccontextmanager
    async def _metered(self, subject: bytes, key: UUID) -> AsyncIterator[_Attempt]:
        # Planning and generation share the same idempotency namespace. A
        # receipt stays uncertain from dispatch until the adapter returns.
        await run_in_threadpool(self.meter.reserve, subject, key)
        attempt = _Attempt()
        try:
            yield attempt
            attempt.state = "success"
        except Unbilled:
            attempt.received(0)
            raise
        finally:
            if not await run_in_threadpool(self.meter.finish, subject, key, attempt.state, attempt.charge):
                raise unavailable()

    async def plan(self, request: Request, data: PlanInput, subject: bytes, idempotency_key: str,
                   permitted: Callable[[], bool]) -> tuple[PlanResult, PlanCheck]:
        from .agent_modes import disconnected

        key = _request_key(request, idempotency_key)
        if not self.personal_budget(request) or not _local_origin(request):
            raise ApiError(422, "INVALID_QUERY", "请在真实开奖个人版确认本次条件解析")
        runtime = self.runtime
        epoch = runtime.epoch

        async def stopped():
            return (not await run_in_threadpool(permitted) or not runtime.enabled or epoch != runtime.epoch
                    or await request.is_disconnected())

        async def check():
            if not runtime.enabled or epoch != runtime.epoch:
                raise ApiError(503, "ASSISTANT_DISABLED", "助手已停用，仍可手选与存图")
            if await stopped():
                raise ApiError(409, "REQUEST_STOPPED", "条件解析已停止，已发送的请求可能计费")

        await check()
        async with self._metered(subject, key) as attempt:
            await check()
            context = PlanContext(message=data.message, agent_mode=data.agent_mode, task_id=idempotency_key,
                                  check=PlanCheck(reading=Reading(data.message) if data.include_review else None,
                                                  include_gaps=data.include_gaps),
                                  repair_consent=data.repair_consent, include_workflow=data.include_workflow)
            token = disconnected.set(stopped)
            try:
                attempt.dispatch()
                raw = await runtime.generate(context)
            finally:
                disconnected.reset(token)
                # Only bounded labels enter the per-process operator report.
                request.state.plan_diagnostics = context.check.diagnostics
            attempt.received(self.meter.policy.charge_units)
            await check()
            if context.check.rejection:
                error = ApiError(503, "ASSISTANT_UNAVAILABLE", "纠错请求未获接受，首次理解可能已计费")
                error.report_reason = context.check.rejection
                raise error
            result = checked_plan(raw, data.message, context.check)
            if result is None:
                error = ApiError(502, "INVALID_SUGGESTION", "条件解析未通过核验，请核对原文")
                error.report_reason = context.check.stage
                raise error
            context.check.diagnostics.append("result." + (context.check.failure or result.status))
        try:
            await check()
        except Exception:
            await run_in_threadpool(self.meter.withhold, subject, key)
            raise
        return result, context.check

    @asynccontextmanager
    async def suggest(self, request: Request, data: SuggestionInput, subject: bytes,
                      idempotency_key: str, *, before_generate: Callable[[], None] | None = None,
                      scope: str | None = None
                      ) -> AsyncIterator[SuggestionResult]:
        """An error during delivery (including a failed history write) restores the slot."""
        key = _request_key(request, idempotency_key)
        runtime, meter, load = self.runtime, self.meter, self.load
        if data.count is not None and (self.source != "snapshot" or not getattr(request.state, "live_personal", False)):
            raise ApiError(422, "INVALID_QUERY", "多注选号仅适用于真实开奖个人版")
        live = runtime.deepseek_budget is not None
        local_solve = data.solve_spec is not None and data.agent_mode is None
        if data.solve_spec and (self.source != "snapshot" or not getattr(request.state, "live_personal", False)
                                or meter.policy.guest_limit is not None or before_generate is None):
            raise ApiError(422, "INVALID_QUERY", "条件选号仅适用于真实开奖个人版对话")
        if not local_solve and self.personal_budget(request) != (data.agent_mode is not None):
            raise ApiError(422, "INVALID_QUERY", "助手预算或模式已变更，请刷新额度并重新确认")
        if local_solve:
            if not _local_origin(request):
                raise ApiError(422, "INVALID_QUERY", "请在本机页面确认本次条件")
        elif live:
            # Browser consent is per request. A stale mock page must never spend a real trial slot.
            if (data.provider_consent != "deepseek" or (data.action == "ask") != bool(data.message)
                    or (data.action == "ask") != bool(data.question_consent) or not _local_origin(request)):
                raise ApiError(422, "INVALID_QUERY", "请在本机页面核对并确认本次 DeepSeek 发送范围")
        elif data.provider_consent is not None or data.action == "ask":
            raise ApiError(422, "INVALID_QUERY", "助手模式已变更，请刷新额度")
        epoch = runtime.epoch
        stoppable = bool(data.agent_mode or local_solve)
        stop_requested = getattr(request.state, "stop_requested", lambda: False)

        def require_enabled():
            if stoppable and stop_requested():
                raise ApiError(409, "REQUEST_STOPPED", "已停止本次请求")
            if not runtime.enabled or runtime.epoch != epoch:
                raise ApiError(503, "ASSISTANT_DISABLED", "助手已停用，仍可手选与存图")

        require_enabled()
        self.references.verify(data, scope, subject, epoch)
        # Each synchronous read finishes (and releases its connection) before
        # the next step. No account store, replay reader or draft write here.
        def prepare_task():
            view = load()[0]
            ctx = prepare(view, data)
            if data.solve_spec:
                from .solve_engine import build_solution
                solution = build_solution(view, data, ctx, UUID(str(request.state.request_id)).int)
                return replace(ctx, task_id=str(key) if data.agent_mode else None, solve_plan=solution)
            if not data.agent_mode:
                return ctx
            plan = None
            if data.action == "ask":
                from .agent_tools import build_plan, required_task
                required = required_task(data.message, bool(data.reference and data.reference.candidate))
                if required and required != data.tool_task:
                    raise ApiError(422, "INVALID_QUERY", "请核对本次工具范围并重新确认")
                if data.history_query:
                    from .history_tools import build_history
                    return replace(ctx, task_id=str(key), history_plan=build_history(view, data))
                if data.tool_task:
                    plan = build_plan(view, data, ctx)
            return replace(ctx, task_id=str(key), tool_plan=plan)

        context = await run_in_threadpool(prepare_task)
        require_enabled()
        async with self._metered(subject, key) as attempt:
            if before_generate is not None:
                # A grant can expire or be revoked during a reservation lock wait.
                await run_in_threadpool(before_generate)
            if stoppable and await request.is_disconnected():
                raise ApiError(409, "REQUEST_STOPPED", "发送前已停止本次请求")
            require_enabled()
            # Once dispatched, keep both reservations until cost is known.
            if not local_solve:
                attempt.dispatch()
            if local_solve:
                from .agent_engine import BoundDelivery
                raw = BoundDelivery("generate_tickets", 0, None)
            elif data.agent_mode:
                # Recheck after a possible wait on SQLite. This callback
                # belongs to the current task only, never to the model input.
                from .agent_modes import disconnected

                async def stopped():
                    if data.tool_task or data.history_query or data.solve_spec:
                        # Check the login, thread, cutoff and snapshot again
                        # before each outbound step, including after lock waits.
                        require_enabled()
                        if before_generate:
                            await run_in_threadpool(before_generate)
                        await run_in_threadpool(lambda: check_current(load()[0], data))
                        require_enabled()
                    return stop_requested() or await request.is_disconnected()

                token = disconnected.set(stopped)
                try:
                    raw = await runtime.generate(context)
                finally:
                    disconnected.reset(token)
            else:
                raw = await runtime.generate(context)
            attempt.received(0 if local_solve else meter.policy.charge_units)
            if data.agent_mode and await request.is_disconnected():
                # A dispatched call may still cost money. Let the transport
                # settle it, but withhold the card and ordinary history.
                raise ApiError(409, "REQUEST_STOPPED", "本次请求已停止，已发送的请求可能计费")
            receipt = None
            history = None
            solution = None
            if data.solve_spec:
                from .solve_engine import checked_solution
                picks, explanation, solution = checked_solution(context, raw)
            elif data.history_query:
                from .history_engine import checked_history
                explanation, history = checked_history(context, raw)
                picks = None
            elif data.tool_task:
                from .agent_engine import checked_delivery
                picks, explanation, receipt = checked_delivery(context, raw)
            else:
                picks, answer = checked_reply(context, raw)
                if data.action == "ask" and (context.analysis or context.count) and picks and getattr(request.state, "live_personal", False):
                    explanation = explain_picks(context, picks)
                    if context.agent_mode and answer == RECHECK_NOTICE:
                        explanation = RECHECK_NOTICE + explanation
                else:
                    explanation = answer.strip() if answer is not None else explain(context, simulated=not live)
            # A cutoff can move the active issue without a generation change.
            await run_in_threadpool(lambda: check_current(load()[0], data))
            require_enabled()
            result = SuggestionResult(
                request_id=request.state.request_id, source=self.source, generation=data.generation,
                issue=data.issue, from_issue=data.from_issue, to_issue=data.to_issue,
                draft_version=data.draft_version, action=data.action, simulated=not (live or local_solve),
                statistics=context.frequencies(), candidate=None if isinstance(picks, list) else picks,
                candidates=picks if isinstance(picks, list) else None,
                explanation=explanation, tool_result=receipt, history_result=history, solve_result=solution,
            )
        # Waiting for a settlement lock can itself span a cutoff or a stop.
        # Only the server knows that this answer was never handed to HTTP.
        try:
            await run_in_threadpool(lambda: check_current(load()[0], data))
            require_enabled()
            if local_solve and await request.is_disconnected():
                raise ApiError(409, "REQUEST_STOPPED", "已停止本机求解")
            yield result
        except Exception:
            await run_in_threadpool(meter.withhold, subject, key)
            raise


def add_assistant_routes(api: FastAPI, service: AssistantService, guest_secret: bytes | None) -> None:
    guests = Guests(guest_secret if guest_secret is not None else secrets.token_bytes(32))

    @api.get(QUOTA_PATH, operation_id="getAssistantQuota", response_model_exclude_unset=True,
             summary="查看游客助手模式、试用次数与预算可用状态",
             responses={status: {"model": Failure} for status in (422, 500, 503)})
    def remaining(request: Request, response: Response) -> AssistantQuota:
        if request.query_params:
            raise ApiError(422, "INVALID_QUERY", "额度查询不接受查询参数")
        return service.remaining(request, guests.subject(request, response))

    @api.post(SUGGEST_PATH, operation_id="suggestNumbers", response_model_exclude_unset=True,
              summary="按当前期次和公开历史生成试用建议",
              responses={status: {"model": Failure} for status in (400, 404, 409, 422, 429, 500, 502, 503, 504)})
    async def suggest(request: Request, data: SuggestionInput, idempotency_key: Key) -> SuggestionResult:
        subject = guests.subject(request)
        scope = "guest:" + data.context_id if data.context_id else None
        async with service.suggest(request, data, subject, idempotency_key, scope=scope) as result:
            service.references.attach(result, scope, subject, service.runtime.epoch)
            return result
