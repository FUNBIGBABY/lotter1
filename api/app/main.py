import asyncio
import logging
import time
from collections.abc import Callable
from contextlib import asynccontextmanager
from typing import TYPE_CHECKING, Annotated
from uuid import uuid4

from fastapi import FastAPI, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException

from .models import MAX_HISTORY, Code, Draws, Failure, ReplayHistory, ReplayReveal, Revision, State
from .service import ApiError, View
from .source import Feed, configured_feed

if TYPE_CHECKING:
    from .account_rollout import AccountRollout
    from .assistant_quota import QuotaService
    from .assistant_runtime import AssistantRuntime
    from .auth import AuthService
    from .sheet_store import SheetStore


def create_app(feed: Feed | None = None, *, check_entry: Callable[[bool], bool] | None = None,
               auth: "AuthService | None" = None, sheets: "SheetStore | None" = None,
               rollout: "AccountRollout | None" = None,
               assistant: "AssistantRuntime | None" = None, quota: "QuotaService | None" = None,
               guest_secret: bytes | None = None, conversations: bool = False) -> FastAPI:
    if sheets is not None and auth is None:
        raise ValueError("账号号码单需要登录服务")
    if conversations and (auth is None or sheets is None or assistant is None):
        raise ValueError("账号会话需要登录服务、账号数据和助手")
    source = feed or configured_feed()

    @asynccontextmanager
    async def lifespan(_api: FastAPI):
        try:
            if assistant is not None:
                _api.state.assistant_loop = asyncio.get_running_loop()
            yield
        finally:
            if assistant is not None:
                await assistant.close()
            source.close()
            if sheets is not None:
                sheets.close()
            if auth is not None:
                auth.store.close()

    api = FastAPI(title="拾彩 · 双色球期次与开奖", version="1.0.0", docs_url=None, redoc_url=None,
                  lifespan=lifespan)
    api.state.account_rollout = rollout
    metered_paths = ()
    if auth is not None:
        from .auth import add_auth_routes
        add_auth_routes(api, auth)
    if sheets is not None:
        from .sheets import add_sheet_routes
        from .sync_http import add_sync_routes
        add_sheet_routes(api, auth, sheets)
        add_sync_routes(api, auth, sheets)

    def problem(request: Request, exc: ApiError) -> JSONResponse:
        request.state.report_reason = getattr(exc, "report_reason", None) or exc.problem.code
        body = Failure(request_id=request.state.request_id, error=exc.problem)
        return JSONResponse(body.model_dump(mode="json"), status_code=exc.status)

    @api.middleware("http")
    async def headers(request: Request, call_next):
        request.state.request_id = uuid4()
        suggestion = request.url.path in metered_paths
        if suggestion:
            started = time.monotonic()
        try:
            response = await call_next(request)
        except Exception:
            # Provider exceptions can contain credentials or private instructions.
            logging.getLogger(__name__).error("Request %s failed", request.state.request_id,
                                             exc_info=auth is None and not suggestion)
            response = problem(request, ApiError(500, "INTERNAL_ERROR", "期次服务暂不可用", True))
        if suggestion:
            elapsed = int((time.monotonic() - started) * 1000)
            logging.getLogger("app.assistant_http").info(
                "request_id=%s status=%d elapsed_ms=%d", request.state.request_id,
                response.status_code, elapsed)
            if request.method == "POST" and request.url.path in metered_paths[1:]:
                api.state.assistant_report.record(response.status_code, elapsed,
                                                  getattr(request.state, "report_reason", None),
                                                  getattr(request.state, "plan_diagnostics", ()))
        response.headers["X-Request-ID"] = str(request.state.request_id)
        response.headers["Cache-Control"] = "no-store"
        return response

    @api.exception_handler(ApiError)
    async def api_error(request: Request, exc: ApiError):
        return problem(request, exc)

    @api.exception_handler(RequestValidationError)
    async def invalid(request: Request, _exc):
        if auth and any(e["loc"] == ("header", "X-CSRF-Token") for e in _exc.errors()):
            from .auth import AuthError, auth_failure
            return auth_failure(request, AuthError("SESSION_CHANGED"))
        return problem(request, ApiError(422, "INVALID_QUERY", "请核对期号和请求参数"))

    @api.exception_handler(HTTPException)
    async def http_error(request: Request, exc: HTTPException):
        if exc.status_code == 405:
            return problem(request, ApiError(405, "METHOD_NOT_ALLOWED", "该接口不支持此请求方式"))
        return problem(request, ApiError(404, "NOT_FOUND", "未找到该接口"))

    def load(*, replay: bool = False) -> tuple[View, bool]:
        try:
            replay_enabled = check_entry(replay) if check_entry else True
            snapshot = source.read()
        except (OSError, ValueError) as exc:
            raise ApiError(503, "SNAPSHOT_UNAVAILABLE", "开奖数据暂不可用，请稍后重试", True) from exc
        return View(snapshot, source.now()), replay_enabled

    if assistant is not None:
        from .assistant_http import QUOTA_PATH, SUGGEST_PATH, AssistantService, add_assistant_routes
        from .assistant_quota import MemoryLedger, QuotaService
        from .assistant_report import TrialReport
        service = AssistantService(assistant, load, source.source, quota or QuotaService(MemoryLedger()))
        api.state.assistant_runtime = assistant
        api.state.assistant_report = TrialReport(service.meter, assistant, conversations=conversations)
        if conversations:
            from .conversations import PREFIX, add_conversation_routes
            metered_paths = (PREFIX + "/quota", PREFIX + "/suggest", PREFIX + "/plan")
            add_conversation_routes(api, auth, sheets, service)
        else:
            metered_paths = (QUOTA_PATH, SUGGEST_PATH)
            add_assistant_routes(api, service, guest_secret)

    errors = {422: {"model": Failure, "description": "参数错误"},
              500: {"model": Failure, "description": "服务异常"},
              503: {"model": Failure, "description": "快照不可用"}}

    @api.get("/api/v1/state", responses=errors, operation_id="getState", summary="读取期次与最近历史范围")
    def state(request: Request) -> State:
        if request.query_params:
            raise ApiError(422, "INVALID_QUERY", "状态接口不接受查询参数")
        view, replay_enabled = load()
        window = view.history[-MAX_HISTORY:]
        return State(
            request_id=request.state.request_id, source=source.source, generation=view.generation,
            server_now=view.now, current_issue=view.current, replay_enabled=replay_enabled,
            pending_issues=[d for d in view.history if d.result_state != "verified"],
            latest_draw=next((d for d in reversed(view.history) if d.result_state == "verified"), None),
            history_from=window[0].code if window else None,
            history_to=window[-1].code if window else None, history_count=len(window),
        )

    @api.get("/api/v1/draws", operation_id="getDraws", summary="读取同版本历史，含起止期和待核验期",
             responses={**errors, 400: {"model": Failure}, 404: {"model": Failure},
                        409: {"model": Failure}})
    def draws(request: Request, start: Annotated[Code, Query(alias="from")],
              to: Code, generation: Revision) -> Draws:
        if (len(request.query_params.multi_items()) != 3 or
                request.query_params.get("generation") != str(generation)):
            raise ApiError(422, "INVALID_QUERY", "请仅提供一组起止期号和版本号")
        view, _ = load()
        return Draws(
            request_id=request.state.request_id, source=source.source, generation=view.generation,
            current_code=view.current.code if view.current else None,
            draws=view.select(start, to, generation),
        )

    replay_errors = {**errors, 403: {"model": Failure, "description": "历史回放暂未开放"}, 404: {"model": Failure}}

    @api.get("/api/v1/replay/{target}/history", operation_id="getReplayHistory",
             summary="读取回放目标之前最多 100 期历史", responses=replay_errors)
    def replay_history(request: Request, target: Code) -> ReplayHistory:
        if request.query_params:
            raise ApiError(422, "INVALID_QUERY", "回放历史不接受查询参数")
        view, _ = load(replay=True)
        label, rows = view.replay_history(target)
        return ReplayHistory(
            request_id=request.state.request_id, source=source.source, generation=view.generation,
            server_now=view.now, target=label, draws=rows,
        )

    @api.post("/api/v1/replay/{target}/reveal", operation_id="revealReplay",
              summary="揭晓同一版本的目标结果，附可连续回放的下一期标识",
              responses={**replay_errors, 409: {"model": Failure}})
    def replay_reveal(request: Request, target: Code, generation: Revision) -> ReplayReveal:
        if request.query_params.multi_items() != [("generation", str(generation))]:
            raise ApiError(422, "INVALID_QUERY", "请仅提供回放历史的版本号")
        view, _ = load(replay=True)
        draw, next_target = view.reveal(target, generation)
        return ReplayReveal(
            request_id=request.state.request_id, source=source.source, generation=view.generation,
            server_now=view.now, draw=draw, next_target=next_target,
        )

    return api


app = create_app()
