"""Opt-in, stateless I01 suggestion endpoint."""

from collections.abc import Callable

from fastapi import FastAPI, Request
from starlette.concurrency import run_in_threadpool

from .assistant_models import SuggestionInput, SuggestionResult, check_current, checked_candidate, explain, prepare
from .assistant_runtime import AssistantRuntime
from .models import Failure, Source
from .service import ApiError, View

SUGGEST_PATH = "/api/v1/assistant/suggest"


def add_assistant_routes(api: FastAPI, runtime: AssistantRuntime,
                         load: Callable[[], tuple[View, bool]], source: Source) -> None:
    @api.post(SUGGEST_PATH, operation_id="suggestNumbers", summary="按当前期次和公开历史生成本机模拟建议",
              responses={status: {"model": Failure} for status in (400, 404, 409, 422, 500, 502, 503, 504)})
    async def suggest(request: Request, data: SuggestionInput) -> SuggestionResult:
        if request.query_params:
            raise ApiError(422, "INVALID_QUERY", "模拟建议不接受查询参数")
        epoch = runtime.epoch

        def require_enabled():
            if not runtime.enabled or runtime.epoch != epoch:
                raise ApiError(503, "ASSISTANT_DISABLED", "模拟助手已停用，仍可手选与存图")

        require_enabled()
        # Each synchronous read finishes (and releases its connection) before
        # the next step. No account store, replay reader or draft write here.
        context = await run_in_threadpool(lambda: prepare(load()[0], data))
        require_enabled()
        raw = await runtime.generate(context)
        candidate = checked_candidate(context, raw)
        # A cutoff can move the active issue without a generation change.
        await run_in_threadpool(lambda: check_current(load()[0], data))
        require_enabled()
        return SuggestionResult(
            request_id=request.state.request_id, source=source, generation=data.generation,
            issue=data.issue, from_issue=data.from_issue, to_issue=data.to_issue,
            draft_version=data.draft_version, action=data.action, simulated=True,
            statistics=context.frequencies(), candidate=candidate, explanation=explain(context),
        )
