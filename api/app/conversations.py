"""Authenticated assistant trial. Temporary requests never call the history store."""

from threading import Lock
from time import monotonic
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, FastAPI, Query, Request
from pydantic import Field
from starlette.concurrency import run_in_threadpool

from .account_rollout import AccountRoute
from .assistant_http import AssistantQuota, AssistantService, Key
from .auth import AuthError, AuthFailure, AuthService, CsrfHeader
from .conversation_models import (BatchRevision, BatchRevisionReply, ConversationDeleted, ConversationDetail, ConversationInput,
                                  ConversationList, ConversationReply, StopReceipt)
from .conversation_store import ConversationStore
from .intent_plan import PlanFailure, PlanInput, PlanResult, RepairReason
from .plan_workflow import PlanReview, PlanWorkflow, workflow
from .plan_identity import TemporaryVersions, expired
from .preference_models import apply_preferences
from .preferences import PreferenceStore, add_preference_routes
from .service import ApiError
from .sheet_store import SheetStore
from .sheets import account
from .temporary_memory import TemporaryGrants, add_temporary_memory_routes, owner_digest

PREFIX = "/api/v1/me/conversations"


class PlanReply(PlanResult):
    request_id: UUID
    requests: Literal[1, 2] = Field(default_factory=lambda: 1)
    repair_reason: RepairReason | None = None
    failure: PlanFailure | None = None
    workflow: PlanWorkflow | None = None
    review: PlanReview | None = None
    gaps: list[Annotated[str, Field(min_length=1, max_length=160)]] = Field(
        default_factory=list, max_length=3, repr=False)


class StopSignals:
    """A stop can arrive before the first POST finishes session checks."""

    def __init__(self):
        self._lock = Lock()
        self._until: dict[tuple[bytes, str], float] = {}

    def stop(self, owner: bytes, key: str):
        with self._lock:
            now = monotonic()
            self._until = {k: v for k, v in self._until.items() if v > now}
            if len(self._until) >= 128 and (owner, key) not in self._until:
                raise ApiError(503, "ASSISTANT_BUSY", "暂时无法确认停止，请核对会话与费用")
            # Longer than the slowest request including local admission.
            self._until[owner, key] = now + 180

    def stopped(self, owner: bytes, key: str) -> bool:
        with self._lock:
            return self._until.get((owner, key), 0) > monotonic()


def add_conversation_routes(api: FastAPI, auth: AuthService | None, sheets: SheetStore | None,
                            service: AssistantService | None) -> None:
    router = APIRouter(prefix=PREFIX, route_class=AccountRoute, responses={
        status: {"model": AuthFailure} for status in (403, 404, 409, 422, 500, 503)
    })
    grants = TemporaryGrants()
    stops = StopSignals()
    temporary_versions = TemporaryVersions()
    add_temporary_memory_routes(router, auth, sheets, grants)

    def identity(request: Request, csrf: str, **query: int | None) -> ConversationStore:
        if any(value is not None and request.query_params.get(key, str(value)) != str(value)
               for key, value in query.items()):
            raise AuthError("INVALID_QUERY")
        store, user = account(auth, sheets, request, csrf, allowed=tuple(query))
        return ConversationStore(store, user, live_personal=getattr(request.state, "live_personal", False))

    @router.get("", operation_id="listConversations", summary="按最近更新顺序查看普通会话，每页 20 项")
    def recent(request: Request, x_csrf_token: CsrfHeader,
               offset: Annotated[int, Query(ge=0, le=2**53 - 1)] = 0) -> ConversationList:
        history = identity(request, x_csrf_token, offset=offset)
        return ConversationList(request_id=request.state.request_id, **history.recent(offset))

    @router.get("/quota", operation_id="getConversationQuota", response_model_exclude_unset=True,
                summary="查看本账号普通和临时对话共用的助手模式与额度")
    def quota(request: Request, x_csrf_token: CsrfHeader) -> AssistantQuota:
        history = identity(request, x_csrf_token)
        return service.remaining(request, history.subject())

    @router.post("/stop", operation_id="stopTurn", summary="使用原请求编号停止个人助手任务，已发费用仍按回执核算")
    def stop(request: Request, x_csrf_token: CsrfHeader, idempotency_key: Key) -> StopReceipt:
        history = identity(request, x_csrf_token)
        if not service.personal_budget(request) or request.headers.getlist("idempotency-key") != [idempotency_key]:
            raise AuthError("INVALID_QUERY")
        stops.stop(owner_digest(history.user, x_csrf_token), idempotency_key)
        return StopReceipt(request_id=request.state.request_id, accepted=True)

    @router.post("/plan", operation_id="planConditions", summary="仅解析本次选号条件，待确认后在本机求解，不写会话",
                 response_model_exclude_unset=True,
                 responses={s: {"model": AuthFailure} for s in (400, 429, 502, 504)})
    async def plan(request: Request, body: PlanInput, x_csrf_token: CsrfHeader,
                   idempotency_key: Key) -> PlanReply:
        history = await run_in_threadpool(identity, request, x_csrf_token)
        owner = owner_digest(history.user, x_csrf_token)

        def permitted():
            # No conversation, preference, ticket or draw reads. Recheck
            # this login after ledger waits and before releasing the preview.
            try:
                current = identity(request, x_csrf_token)
            except AuthError:
                return False
            return current.user == history.user and not stops.stopped(owner, idempotency_key)

        preview, check = await service.plan(request, body, history.subject(), idempotency_key, permitted)
        # The caller cannot supply the receipt and the model never sees it.
        receipt = dict(requests=check.requests, repair_reason=check.repair_reason) if body.repair_consent else {}
        if body.include_failure:
            receipt["failure"] = check.failure
        if body.include_workflow:
            # A rejected proposal is not evidence of missing user information.
            internal = body.include_failure and check.failure is not None
            receipt["workflow"] = workflow(preview.spec, preview.periods, preview.status,
                                           "conditions" if internal else check.need, check.repair_reason)
        if body.include_review:
            receipt["review"] = check.reading.review(preview.spec.count) if preview.spec and check.reading else None
        if body.include_gaps:
            receipt["gaps"] = (check.reading.excerpts(check.missing)
                               if preview.status == "clarify" and check.reading else [])
        return PlanReply(request_id=request.state.request_id, **preview.model_dump(), **receipt)

    @router.post("/revise", operation_id="reviseBatch", summary="从当前普通会话的多注方案追加本机修改或恢复版本")
    def revise(request: Request, body: BatchRevision, x_csrf_token: CsrfHeader) -> BatchRevisionReply:
        history = identity(request, x_csrf_token)
        if (not history.live_personal or request.url.hostname != "127.0.0.1"
                or request.headers.getlist("origin") != [f"http://{request.url.netloc}"]):
            raise AuthError("INVALID_QUERY")

        def guard():
            if identity(request, x_csrf_token).user != history.user:
                raise AuthError("SESSION_CHANGED")

        return history.revise(body, request.state.request_id, guard)

    @router.post("/suggest", operation_id="suggestTurn", summary="获取账号助手建议，仅普通会话保存本轮消息",
                 responses={s: {"model": AuthFailure} for s in (400, 429, 502, 504)})
    async def suggest(request: Request, body: ConversationInput, x_csrf_token: CsrfHeader,
                      idempotency_key: Key) -> ConversationReply:
        history = await run_in_threadpool(identity, request, x_csrf_token)
        if body.conversation_id is not None:
            # Reject stale or foreign history before spending any budget. Recheck under the write lock.
            await run_in_threadpool(history.check, body.conversation_id, body.base_version)
        epoch = service.runtime.epoch
        preferences = PreferenceStore(history.store, history.user)
        key = body.temporary_grant
        owner = owner_digest(history.user, x_csrf_token) if key else None
        subject = history.subject()
        stoppable = bool(body.suggestion.agent_mode or body.suggestion.solve_spec)
        if stoppable:
            sender = owner_digest(history.user, x_csrf_token)
            request.state.stop_requested = lambda: stops.stopped(sender, idempotency_key)
        scope = None
        if body.mode == "ordinary" and body.conversation_id:
            scope = f"ordinary:{body.conversation_id}"
        elif body.mode == "temporary" and body.suggestion.context_id:
            login = owner_digest(history.user, x_csrf_token).hex()
            scope = f"temporary:{login}:{body.suggestion.context_id}"

        def guard():
            # Recheck after generation and any write-lock wait. A session may have been revoked.
            if identity(request, x_csrf_token).user != history.user:
                raise AuthError("SESSION_CHANGED")
            if epoch != service.runtime.epoch or not service.runtime.enabled:
                raise ApiError(503, "ASSISTANT_DISABLED", "助手已停用，仍可手选与存图")
            if key:
                grants.require(key, owner, body.memory_version)
            if stoppable and request.state.stop_requested():
                raise ApiError(409, "REQUEST_STOPPED", "已停止本次请求")

        def recheck():
            preferences.recheck(body.memory_version, guard)

        parent = None
        if history.live_personal and body.suggestion.edit:
            parent = body.suggestion.reference.plan
            if parent is None:
                raise expired()

        def plan_guard():
            # Runs after verification of the signed reference, before the
            # model request, including when editing an earlier branch.
            guard()
            if body.conversation_id is not None:
                history.check(body.conversation_id, body.base_version)
            elif parent is not None:
                temporary_versions.check(parent)

        suggestion, memory = body.suggestion, None
        if body.memory_version is not None:
            if key:
                grants.require(key, owner, body.memory_version)
            snapshot = await run_in_threadpool(preferences.state, request.state.request_id, guard,
                                               expected=body.memory_version)
            suggestion, memory = apply_preferences(suggestion, snapshot.version, snapshot.items, body.confirm_locked)
        guarded = suggestion.tool_task or suggestion.history_query or suggestion.solve_spec or parent
        before_generate = plan_guard if guarded else recheck if key else None
        async with service.suggest(request, suggestion, subject, idempotency_key,
                                   before_generate=before_generate, scope=scope) as result:
            if body.mode == "ordinary":
                summary = await run_in_threadpool(history.append, body, result, guard, memory=memory)
                scope = f"ordinary:{summary.id}"
            else:
                await run_in_threadpool(recheck if key else guard)
                summary = None
                if history.live_personal:
                    temporary_versions.assign(result, parent, editable=memory is None and scope is not None)
            # Preference grants and any result derived from them cannot be
            # replayed as a follow-up after the user revokes access.
            if memory is None:
                service.references.attach(result, scope, subject, epoch)
            return ConversationReply(request_id=request.state.request_id, conversation=summary, result=result,
                                     memory=memory)

    @router.get("/{id}", operation_id="getConversation", summary="查看普通会话内容，读取指定版本之前的最近 20 轮")
    def detail(id: UUID, request: Request, x_csrf_token: CsrfHeader,
               before: Annotated[int | None, Query(ge=1, le=2**53 - 1)] = None) -> ConversationDetail:
        history = identity(request, x_csrf_token, before=before)
        page = ConversationDetail(request_id=request.state.request_id, **history.detail(id, before))
        if service.runtime.deepseek_budget is not None and service.runtime.enabled:
            subject = history.subject()
            for turn in page.turns:
                if turn.memory is None:
                    service.references.attach(turn.result, f"ordinary:{id}", subject, service.runtime.epoch)
        return page

    @router.delete("/{id}", operation_id="deleteConversation", summary="按版本删除普通会话及其消息，保留选注和偏好")
    def remove(id: UUID, request: Request, x_csrf_token: CsrfHeader,
               version: Annotated[int, Query(ge=1, le=2**53 - 1)]) -> ConversationDeleted:
        history = identity(request, x_csrf_token, version=version)
        history.remove(id, version)
        return ConversationDeleted(request_id=request.state.request_id, id=id)

    api.include_router(router)
    add_preference_routes(api, auth, sheets)
