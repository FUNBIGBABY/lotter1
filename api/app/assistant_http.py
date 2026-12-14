"""Opt-in guest simulator. Only accounting metadata survives a request."""

import hmac
import re
import secrets
from collections.abc import Callable
from dataclasses import asdict
from typing import Annotated
from uuid import UUID

from fastapi import FastAPI, Header, Request, Response
from pydantic import AwareDatetime
from starlette.concurrency import run_in_threadpool

from .assistant_models import SuggestionInput, SuggestionResult, check_current, checked_candidate, explain, prepare
from .assistant_quota import MemoryLedger, QuotaService, unavailable
from .assistant_runtime import AssistantRuntime, Unbilled
from .models import Failure, Model, Source
from .service import ApiError, View

QUOTA_PATH = "/api/v1/assistant/quota"
SUGGEST_PATH = "/api/v1/assistant/suggest"
COOKIE = "shicai_assistant_guest"
Key = Annotated[str, Header(alias="Idempotency-Key",
                            pattern=r"^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$")]


class AssistantQuota(Model):
    request_id: UUID
    limit: int
    remaining: int
    pending: int
    resets_at: AwareDatetime
    budget_available: bool
    enabled: bool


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


def add_assistant_routes(api: FastAPI, runtime: AssistantRuntime,
                         load: Callable[[], tuple[View, bool]], source: Source,
                         quota: QuotaService | None, guest_secret: bytes | None) -> None:
    meter = quota if quota is not None else QuotaService(MemoryLedger())
    guests = Guests(guest_secret if guest_secret is not None else secrets.token_bytes(32))

    @api.get(QUOTA_PATH, operation_id="getAssistantQuota", summary="查看游客试用次数与预算可用状态",
             responses={status: {"model": Failure} for status in (422, 500, 503)})
    def remaining(request: Request, response: Response) -> AssistantQuota:
        if request.query_params:
            raise ApiError(422, "INVALID_QUERY", "额度查询不接受查询参数")
        usage = meter.usage(guests.subject(request, response))
        return AssistantQuota(request_id=request.state.request_id, enabled=runtime.enabled, **asdict(usage))

    @api.post(SUGGEST_PATH, operation_id="suggestNumbers", summary="按当前期次和公开历史生成本机模拟建议",
              responses={status: {"model": Failure} for status in (400, 404, 409, 422, 429, 500, 502, 503, 504)})
    async def suggest(request: Request, data: SuggestionInput, idempotency_key: Key) -> SuggestionResult:
        if request.query_params or request.headers.getlist("idempotency-key") != [idempotency_key]:
            raise ApiError(422, "INVALID_QUERY", "请仅提供一个请求编号且不要携带查询参数")
        epoch = runtime.epoch

        def require_enabled():
            if not runtime.enabled or runtime.epoch != epoch:
                raise ApiError(503, "ASSISTANT_DISABLED", "模拟助手已停用，仍可手选与存图")

        require_enabled()
        subject, key = guests.subject(request), UUID(idempotency_key)
        # Each synchronous read finishes (and releases its connection) before
        # the next step. No account store, replay reader or draft write here.
        context = await run_in_threadpool(lambda: prepare(load()[0], data))
        require_enabled()
        await run_in_threadpool(meter.reserve, subject, key)
        state, charge = "failed", 0
        try:
            require_enabled()
            # Once dispatched, keep both reservations until cost is known.
            state, charge = "uncertain", None
            raw = await runtime.generate(context)
            state, charge = "failed", meter.policy.charge_units
            candidate = checked_candidate(context, raw)
            # A cutoff can move the active issue without a generation change.
            await run_in_threadpool(lambda: check_current(load()[0], data))
            require_enabled()
            result = SuggestionResult(
                request_id=request.state.request_id, source=source, generation=data.generation,
                issue=data.issue, from_issue=data.from_issue, to_issue=data.to_issue,
                draft_version=data.draft_version, action=data.action, simulated=True,
                statistics=context.frequencies(), candidate=candidate, explanation=explain(context),
            )
            state = "success"
        except Unbilled:
            state, charge = "failed", 0
            raise
        finally:
            if not await run_in_threadpool(meter.finish, subject, key, state, charge):
                raise unavailable()
        # Waiting for a settlement lock can itself span a cutoff or a stop.
        # Only the server knows that this answer was never handed to HTTP.
        try:
            await run_in_threadpool(lambda: check_current(load()[0], data))
            require_enabled()
        except Exception:
            await run_in_threadpool(meter.withhold, subject, key)
            raise
        return result
