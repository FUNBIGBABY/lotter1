"""Bounded model calls on the application's asyncio event loop."""

from __future__ import annotations

import asyncio
import math
from typing import TYPE_CHECKING, Protocol

from .service import ApiError

if TYPE_CHECKING:
    from .assistant_models import SuggestionContext
    from .deepseek_budget import DeepSeekBudget
    from .intent_plan import PlanContext


class ModelAdapter(Protocol):
    async def generate(self, context: SuggestionContext | PlanContext) -> object:
        """Return an untrusted result for independent validation."""
        ...


class Declined(Exception):
    """Adapter confirms no billable work was accepted."""

    def __init__(self, message: str = "", *, report_reason: str | None = None):
        super().__init__(message)
        self.report_reason = report_reason


class Unbilled(ApiError):
    """The runtime can release the entire reservation on this failure."""

    report_reason: str | None = None


def _disabled() -> ApiError:
    return ApiError(503, "ASSISTANT_DISABLED", "AI 辅助暂未开放，仍可手选号码")


def _timeout() -> ApiError:
    return ApiError(504, "ASSISTANT_TIMEOUT", "AI 响应超时，请稍后重试", True)


def _unavailable() -> ApiError:
    return ApiError(503, "ASSISTANT_UNAVAILABLE", "AI 辅助暂时不可用，请稍后重试", True)


class AssistantRuntime:
    """Admission and switching run on the same event loop, without a wait queue."""

    def __init__(self, adapter: ModelAdapter, *, enabled: bool = False,
                 max_concurrency: int = 1, timeout_seconds: float = 3.0,
                 deepseek_budget: DeepSeekBudget | None = None):
        if type(max_concurrency) is not int or max_concurrency < 1:
            raise ValueError("模型并发上限必须为正整数")
        if (type(timeout_seconds) not in (int, float) or not math.isfinite(timeout_seconds)
                or timeout_seconds <= 0):
            raise ValueError("模型超时秒数必须为有限正数")
        self._adapter = adapter
        self.deepseek_budget = deepseek_budget
        self._limit = max_concurrency
        self._timeout = timeout_seconds
        self._active: dict[asyncio.Task, asyncio.Future] = {}
        self._closed = self._enabled = False
        self._epoch = 0
        self.set_enabled(enabled)

    @property
    def enabled(self) -> bool:
        return self._enabled

    @property
    def epoch(self) -> int:
        """Also check this before returning a result after other async work."""
        return self._epoch

    def set_enabled(self, enabled: bool) -> None:
        if type(enabled) is not bool:
            raise ValueError("模型开关必须为布尔值")
        if enabled and self._closed:
            raise RuntimeError("模型服务已关闭")
        if enabled == self._enabled:
            return
        self._enabled = enabled
        self._epoch += 1
        if not enabled:
            for task, stopped in self._active.items():
                if not stopped.done():
                    # Wake the request even if the adapter delays cancellation.
                    stopped.set_result(None)
                    if not task.cancelling():
                        task.cancel()

    async def _invoke(self, context: SuggestionContext | PlanContext) -> object:
        try:
            return await self._adapter.generate(context)
        except Declined as exc:
            error = Unbilled(503, "ASSISTANT_UNAVAILABLE", "AI 辅助暂时不可用，请稍后重试", True)
            # Only these local categories can cross the exception boundary.
            reason = exc.report_reason
            if reason == "BUDGET_EXHAUSTED":
                error = Unbilled(429, "BUDGET_EXHAUSTED", "DeepSeek 可用预算不足，仍可手选与存图")
            elif reason == "REQUEST_STOPPED":
                error = Unbilled(409, "REQUEST_STOPPED", "发送前已停止本次请求")
            elif reason == "QUOTA_UNAVAILABLE":
                error = Unbilled(503, "QUOTA_UNAVAILABLE", "无法核实试用总额度，已暂停发送", True)
            elif reason == "INPUT_LIMIT" and context.action == "ask":
                error = Unbilled(422, "INPUT_LIMIT", "本次提问内容较长，请缩短问题或取消引用后再试")
                error.report_reason = reason
            elif type(reason) is str and reason in ("PROVIDER_AUTH", "PROVIDER_BALANCE", "INPUT_LIMIT"):
                error.report_reason = reason
        except TimeoutError:
            error = _timeout()
        except ApiError as exc:
            # Only re-emit fixed application errors for locally checked tool
            # permissions and snapshot changes. Never echo supplier details.
            if any(getattr(context, name, None) for name in ("tool_plan", "history_plan", "solve_plan")) and exc.problem.code in (
                "STALE_GENERATION", "STALE_ISSUE", "CONVERSATION_NOT_FOUND", "VERSION_CONFLICT",
                "ASSISTANT_DISABLED", "REQUEST_STOPPED", "TOOL_CONFLICT", "TOOL_UNAVAILABLE",
            ):
                raise
            error = _unavailable()
        except Exception:
            error = _unavailable()
        # Provider exceptions may carry credentials and request bodies.
        # Leave the exception handler before raising the public error.
        raise error

    def _finished(self, task: asyncio.Task) -> None:
        self._active.pop(task)
        if not task.cancelled():
            task.exception()  # Consume failures even after the request went away.

    async def generate(self, context: SuggestionContext | PlanContext) -> object:
        if not self._enabled:
            raise _disabled()
        # A completed task can still be waiting for its done callback.
        if sum(not task.done() for task in self._active) >= self._limit:
            raise Unbilled(503, "ASSISTANT_BUSY", "AI 辅助正在忙，请稍后重试", True)

        loop = asyncio.get_running_loop()
        epoch = self._epoch
        timeout = self._timeout
        if getattr(context, "agent_mode", None):
            from .agent_modes import MODES
            timeout = min(timeout, MODES[context.agent_mode].timeout_seconds)
        deadline = loop.time() + timeout
        stopped = loop.create_future()
        task = loop.create_task(self._invoke(context))
        self._active[task] = stopped
        task.add_done_callback(self._finished)
        try:
            done, _ = await asyncio.wait((task, stopped), timeout=timeout,
                                         return_when=asyncio.FIRST_COMPLETED)
            if epoch != self._epoch:
                raise _disabled()
            if task not in done or loop.time() >= deadline:
                raise _timeout()
            if task.cancelled():
                raise _unavailable()
            return task.result()
        finally:
            # The slot belongs to the adapter until it actually finishes.
            if not task.done() and not task.cancelling():
                task.cancel()

    async def close(self) -> None:
        self._closed = True
        self.set_enabled(False)
        if self._active:
            await asyncio.wait(tuple(self._active), timeout=self._timeout)
