"""Exercise the model call boundary without any outbound service."""

import asyncio
from unittest.mock import AsyncMock

import pytest

from app.assistant_runtime import AssistantRuntime
from app.service import ApiError

pytestmark = pytest.mark.anyio


@pytest.fixture
def anyio_backend():
    return "asyncio"


async def rejected(request, code: str, status: int = 503):
    with pytest.raises(ApiError) as caught:
        await request
    error = caught.value
    assert error.status == status and error.problem.code == code
    assert error.problem.retryable == (code != "ASSISTANT_DISABLED")
    return error


async def test_settings_are_explicit_and_fail_closed():
    adapter = AsyncMock()
    for setting, values in {
        "enabled": [1, "true", None],
        "max_concurrency": [0, -2, True, 1.5, "2"],
        "timeout_seconds": [0, -1, False, "1", float("inf"), float("nan")],
    }.items():
        for value in values:
            with pytest.raises(ValueError):
                AssistantRuntime(adapter, **{setting: value})

    runtime = AssistantRuntime(adapter)
    with pytest.raises(ValueError):
        runtime.set_enabled("true")
    assert not runtime.enabled
    await rejected(runtime.generate(object()), "ASSISTANT_DISABLED")
    adapter.generate.assert_not_awaited()


async def test_rejects_excess_requests_without_queuing_and_reuses_slots():
    busy, release = asyncio.Event(), asyncio.Event()
    seen = []

    class Adapter:
        async def generate(self, context):
            seen.append(context)
            if len(seen) == 2:
                busy.set()
            await release.wait()
            return context

    runtime = AssistantRuntime(Adapter(), enabled=True, max_concurrency=2)
    first, second, third = object(), object(), object()
    calls = [asyncio.create_task(runtime.generate(item)) for item in (first, second)]
    await asyncio.wait_for(busy.wait(), 2)
    epoch = runtime.epoch
    runtime.set_enabled(True)
    assert runtime.epoch == epoch
    await rejected(runtime.generate(third), "ASSISTANT_BUSY")
    release.set()
    assert await asyncio.gather(*calls) == [first, second]
    assert seen == [first, second]
    assert await runtime.generate(third) is third


class SlowCleanup:
    """An adapter can still be working after it received cancellation."""

    def __init__(self):
        self.started = asyncio.Event()
        self.cancelled = asyncio.Event()
        self.release = asyncio.Event()
        self.finished = asyncio.Event()
        self.calls = 0

    async def generate(self, context):
        self.calls += 1
        if self.calls > 1:
            return "fresh"
        self.started.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            self.cancelled.set()
            await self.release.wait()
            return "stale"
        finally:
            self.finished.set()


@pytest.mark.parametrize("reason", ["timeout", "pause", "caller"])
async def test_stops_promptly_and_counts_the_real_work_until_cleanup_finishes(reason):
    adapter = SlowCleanup()
    runtime = AssistantRuntime(adapter, enabled=True, timeout_seconds=0.1 if reason == "timeout" else 5)
    started = runtime.epoch
    call = asyncio.create_task(runtime.generate(object()))
    try:
        async with asyncio.timeout(2):
            await adapter.started.wait()
            if reason == "pause":
                runtime.set_enabled(False)
                await rejected(runtime.generate(object()), "ASSISTANT_DISABLED")
                runtime.set_enabled(True)
                assert runtime.epoch != started
                await rejected(call, "ASSISTANT_DISABLED")
            elif reason == "caller":
                call.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await call
            else:
                await rejected(call, "ASSISTANT_TIMEOUT", 504)
            await adapter.cancelled.wait()
            assert not adapter.finished.is_set()
            await rejected(runtime.generate(object()), "ASSISTANT_BUSY")
            assert adapter.calls == 1
    finally:
        adapter.release.set()
    await asyncio.wait_for(adapter.finished.wait(), 1)
    assert await runtime.generate(object()) == "fresh"


async def test_rejects_even_a_completed_result_if_the_switch_changed_before_delivery():
    class Adapter:
        async def generate(self, context):
            loop = asyncio.get_running_loop()
            loop.call_soon(runtime.set_enabled, False)
            loop.call_soon(runtime.set_enabled, True)
            return "stale"

    runtime = AssistantRuntime(Adapter(), enabled=True)
    await rejected(runtime.generate(object()), "ASSISTANT_DISABLED")
    assert runtime.enabled


@pytest.mark.parametrize("error, code, status", [
    (TimeoutError, "ASSISTANT_TIMEOUT", 504),
    (RuntimeError, "ASSISTANT_UNAVAILABLE", 503),
    (asyncio.CancelledError, "ASSISTANT_UNAVAILABLE", 503),
])
async def test_adapter_errors_do_not_expose_details_or_hold_a_slot(error, code, status, caplog):
    secret = "private user@example.invalid mock-credential"
    adapter = AsyncMock()
    adapter.generate.side_effect = [error(secret), "ok"]
    runtime = AssistantRuntime(adapter, enabled=True)
    failure = await rejected(runtime.generate(secret), code, status)
    assert secret not in failure.problem.model_dump_json() + str(failure) + caplog.text
    assert failure.__cause__ is failure.__context__ is None
    assert await runtime.generate(object()) == "ok"
    assert adapter.generate.await_count == 2


async def test_close_cancels_active_calls_and_prevents_reopening():
    adapter = SlowCleanup()
    runtime = AssistantRuntime(adapter, enabled=True)
    call = asyncio.create_task(runtime.generate(object()))
    await asyncio.wait_for(adapter.started.wait(), 2)
    adapter.release.set()
    await runtime.close()
    await rejected(call, "ASSISTANT_DISABLED")
    assert adapter.cancelled.is_set() and adapter.finished.is_set()
    await runtime.close()
    with pytest.raises(RuntimeError):
        runtime.set_enabled(True)
    await rejected(runtime.generate(object()), "ASSISTANT_DISABLED")
