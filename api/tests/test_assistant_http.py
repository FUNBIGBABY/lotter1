"""I01 HTTP boundary. All requests run inside ASGI with a local model double."""

import asyncio
import logging
import re
from contextlib import asynccontextmanager
from unittest.mock import AsyncMock, Mock
from uuid import UUID, uuid4

import httpx
import pytest

from app.assistant_models import MockAdapter
from app.assistant_runtime import AssistantRuntime
from app.main import create_app
from app.source import Feed, sample_feed

pytestmark = pytest.mark.anyio
PATH = "assistant/suggest"
DRAFT = {
    "pick": {"reds": [8, 16], "blue": 13},
    "locked": {"reds": [8], "blue": None},
    "excluded": {"reds": [1, 3], "blues": [4, 8]},
}
REQUEST = dict(issue="2026142", generation=1, from_issue="2026139", to_issue="2026141",
               draft_version=17, action="complete", draft=DRAFT)


@pytest.fixture
def anyio_backend():
    return "asyncio"


@asynccontextmanager
async def client(runtime=None, feed=None):
    async def fresh_key(request):
        if request.method == "POST":
            request.headers["Idempotency-Key"] = str(uuid4())

    app = create_app(feed or sample_feed("before"), assistant=runtime)
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1:8010/api/v1/",
        event_hooks={"request": [fresh_key]},
    ) as http:
        if runtime:
            assert (await http.get("assistant/quota")).status_code == 200
        yield http


def body(response, status=200):
    assert response.status_code == status, response.text
    assert response.headers["cache-control"] == "no-store"
    assert "set-cookie" not in response.headers
    data = response.json()
    assert response.headers["x-request-id"] == data["request_id"]
    assert UUID(data["request_id"]).version == 4
    return data


def error(response, status, code):
    data = body(response, status)
    assert set(data) == {"request_id", "error"}
    assert set(data["error"]) == {"code", "message", "retryable"}
    assert data["error"]["code"] == code


async def test_default_services_do_not_expose_assistant_and_disabled_runtime_never_reads_draws():
    async with client() as http:
        error(await http.post(PATH, json=REQUEST), 404, "NOT_FOUND")
    feed = sample_feed("before")
    read = Mock(wraps=feed.read)
    adapter = AsyncMock()
    async with client(AssistantRuntime(adapter), Feed("sample", read, feed.now)) as http:
        error(await http.post(PATH, json=REQUEST), 503, "ASSISTANT_DISABLED")
        read.assert_not_called()
        adapter.generate.assert_not_awaited()
        assert body(await http.get("state"))["current_issue"]["code"] == REQUEST["issue"]


@pytest.mark.parametrize("action", ["complete", "suggest", "analyze"])
async def test_response_identifies_its_exact_draft_range_and_verified_frequencies(action):
    adapter = AsyncMock()
    adapter.generate.side_effect = MockAdapter().generate
    async with client(AssistantRuntime(adapter, enabled=True)) as http:
        data = body(await http.post(PATH, json={**REQUEST, "action": action}))
        assert set(data) == {"request_id", "issue", "source", "generation", "from_issue", "to_issue",
                             "draft_version", "action", "simulated", "candidate", "statistics", "explanation"}
        for field in ("issue", "generation", "from_issue", "to_issue", "draft_version"):
            assert data[field] == REQUEST[field]
        assert data["simulated"] is True and data["source"] == "sample"
        assert data["action"] == action and data["explanation"]
        history = body(await http.get("draws?from=2026139&to=2026141&generation=1"))
        draws = history["draws"]
        assert data["statistics"] == {
            "sample_size": 3,
            "red_counts": [sum(n in row["reds"] for row in draws) for n in range(1, 34)],
            "blue_counts": [sum(n == row["blue"] for row in draws) for n in range(1, 17)],
        }
        context, = adapter.generate.await_args.args
        if action == "analyze":
            assert data["candidate"] is None
            assert not (context.required_reds or context.required_blue or context.excluded_reds or context.excluded_blues)
        else:
            reds, blue = data["candidate"]["reds"], data["candidate"]["blue"]
            assert reds == sorted(set(reds)) and len(reds) == 6 and 8 in reds
            assert not {1, 3}.intersection(reds) and blue not in (4, 8)
            if action == "complete":
                assert 16 in reds and blue == 13
        # No account services are mounted in the guest simulator.
        error(await http.get("me/issues/2026142"), 404, "NOT_FOUND")


async def test_waiting_for_a_result_excludes_it_from_statistics_without_blocking_the_new_issue():
    query = {**REQUEST, "issue": "2026143", "from_issue": "2026141", "to_issue": "2026142",
             "action": "analyze", "draft_version": 0, "draft": None}
    async with client(AssistantRuntime(MockAdapter(), enabled=True), sample_feed("waiting")) as http:
        result = body(await http.post(PATH, json=query))
        stats = result["statistics"]
        assert stats["sample_size"] == 1 and sum(stats["red_counts"]) == 6
        assert stats["blue_counts"] == [1] + [0] * 15
        pending = {**query, "from_issue": "2026142"}
        error(await http.post(PATH, json=pending), 409, "NO_VERIFIED_DRAWS")
        new = body(await http.post(PATH, json={**pending, "action": "suggest"}))
        assert new["candidate"] and new["issue"] == "2026143" and new["statistics"]["sample_size"] == 0


@pytest.mark.parametrize("override", [
    {"action": "save"}, {"generation": True}, {"draft_version": -1}, {"draft_version": 2**53},
    {"message": "密" * 257}, {"message": "a\0b"}, {"issue": 2026142},
    {"draft": {**DRAFT, "locked": {"reds": [9], "blue": None}}},
    {"draft": {**DRAFT, "excluded": {"reds": [], "blues": [13]}}},
    {"statistics": {"sample_size": 3}}, {"replay": True}, {"user_id": "alice"},
    {"memory_enabled": True}, {"scenario": "ok"},
])
async def test_invalid_or_privileged_inputs_do_not_reach_the_model(override):
    adapter = AsyncMock()
    async with client(AssistantRuntime(adapter, enabled=True)) as http:
        error(await http.post(PATH, json={**REQUEST, **override}), 422, "INVALID_QUERY")
        adapter.generate.assert_not_awaited()


async def test_only_live_context_is_eligible_and_callers_cannot_override_the_range():
    adapter = AsyncMock()
    async with client(AssistantRuntime(adapter, enabled=True)) as http:
        error(await http.get(PATH), 405, "METHOD_NOT_ALLOWED")
        error(await http.post(PATH + "?replay=2026141", json=REQUEST), 422, "INVALID_QUERY")
        for change, status, code in [
            ({"issue": "2026141"}, 409, "STALE_ISSUE"),
            ({"generation": 2}, 409, "STALE_GENERATION"),
            ({"to_issue": "2026142"}, 404, "UNKNOWN_ISSUE"),
            ({"to_issue": "2026138"}, 400, "INVALID_RANGE"),
        ]:
            error(await http.post(PATH, json={**REQUEST, **change}), status, code)
        adapter.generate.assert_not_awaited()


async def test_no_open_issue_never_calls_the_model():
    feed = sample_feed()
    cutoff = feed.read().issues[-1].cutoff_at
    adapter = AsyncMock()
    async with client(AssistantRuntime(adapter, enabled=True), Feed("snapshot", feed.read, lambda: cutoff)) as http:
        error(await http.post(PATH, json={**REQUEST, "generation": 2, "issue": "2026143"}), 409, "STALE_ISSUE")
        adapter.generate.assert_not_awaited()


@pytest.mark.parametrize("scenario, status, code", [
    ("invalid", 502, "INVALID_SUGGESTION"),
    ("miscount", 502, "INVALID_SUGGESTION"),
    ("timeout", 504, "ASSISTANT_TIMEOUT"),
    ("unavailable", 503, "ASSISTANT_UNAVAILABLE"),
])
async def test_no_partial_answer_or_provider_details_on_failure(scenario, status, code):
    runtime = AssistantRuntime(MockAdapter(scenario), enabled=True, timeout_seconds=0.05)
    async with client(runtime) as http:
        response = await http.post(PATH, json=REQUEST)
        error(response, status, code)
        assert "Simulated provider" not in response.text
        assert body(await http.get("state"))["current_issue"]["code"] == REQUEST["issue"]


async def test_only_trace_status_and_duration_are_logged_even_when_provider_raises(caplog):
    caplog.set_level(logging.INFO, logger="app.assistant_http")
    adapter = AsyncMock()
    private = "私人测试指令 1998-01-23 alice@example.invalid"
    headers = {"Authorization": "Bearer private-authorization"}
    async with client(AssistantRuntime(adapter, enabled=True)) as http:
        http.cookies.set("session", "private-cookie")
        for status in (503, 200):
            adapter.generate.side_effect = RuntimeError("private-provider-key") if status == 503 else MockAdapter().generate
            response = await http.post(PATH, json={**REQUEST, "message": private}, headers=headers)
            result = body(response, status)
            events = [r for r in caplog.records if r.name == "app.assistant_http"
                      and result["request_id"] in r.getMessage()]
            assert len(events) == 1
            line = events[0].getMessage()
            assert re.fullmatch(rf"request_id={result['request_id']} status={status} elapsed_ms=\d+", line)
            assert not events[0].exc_info
            for secret in ("私人测试指令", "1998-01-23", "alice@example.invalid", "private-cookie",
                           "private-authorization", "private-provider-key", "[8, 16]"):
                assert secret not in caplog.text and secret not in response.text


@pytest.mark.parametrize("transition, code", [
    ("cutoff", "STALE_ISSUE"), ("correction", "STALE_GENERATION"), ("disable", "ASSISTANT_DISABLED"),
])
async def test_while_busy_public_routes_work_and_late_results_are_suppressed(transition, code):
    active = sample_feed("published" if transition == "correction" else "before")
    feed = Feed("sample", lambda: active.read(), lambda: active.now())
    entered, release = asyncio.Event(), asyncio.Event()

    async def delayed(context):
        entered.set()
        await release.wait()
        return await MockAdapter().generate(context)

    adapter = AsyncMock()
    adapter.generate.side_effect = delayed
    runtime = AssistantRuntime(adapter, enabled=True, max_concurrency=1, timeout_seconds=8)
    async with client(runtime, feed) as http:
        query = dict(REQUEST)
        if transition == "correction":
            query.update(issue="2026143", generation=2, to_issue="2026142")
        first = asyncio.create_task(http.post(PATH, json=query))
        try:
            await asyncio.wait_for(entered.wait(), 3)
            error(await http.post(PATH, json=query), 503, "ASSISTANT_BUSY")
            assert body(await http.get("state"))["current_issue"]["code"] == query["issue"]
            history = body(await http.get("replay/2026140/history"))
            assert history["draws"][-1]["code"] == "2026139"
            assert not first.done() and adapter.generate.await_count == 1
            if transition == "disable":
                runtime.set_enabled(False)
                runtime.set_enabled(True)
            else:
                active = sample_feed("waiting" if transition == "cutoff" else "corrected")
        finally:
            release.set()
            response = await asyncio.wait_for(first, 3)
        error(response, 503 if transition == "disable" else 409, code)


@pytest.mark.parametrize("read_number", [1, 2], ids=["before-model", "before-response"])
@pytest.mark.parametrize("fault", ["restart", "unavailable", "unexpected"])
async def test_both_snapshot_reads_fail_closed_without_leaking_internals(read_number, fault, caplog):
    feed = sample_feed("before")
    adapter = AsyncMock()
    adapter.generate.side_effect = MockAdapter().generate
    runtime = AssistantRuntime(adapter, enabled=True)
    loop = asyncio.get_running_loop()

    def restart():
        runtime.set_enabled(False)
        runtime.set_enabled(True)

    def read():
        if reader.call_count == read_number:
            if fault == "unavailable":
                raise OSError("private-snapshot-location")
            if fault == "unexpected":
                raise RuntimeError("private-snapshot-location")
            # Queue both transitions on the event loop before the worker
            # returns its snapshot, with no dependence on a timed sleep.
            loop.call_soon_threadsafe(restart)
        return feed.read()

    reader = Mock(side_effect=read)
    async with client(runtime, Feed("snapshot", reader, feed.now)) as http:
        response = await http.post(PATH, json=REQUEST)
        status, code = {
            "restart": (503, "ASSISTANT_DISABLED"), "unavailable": (503, "SNAPSHOT_UNAVAILABLE"),
            "unexpected": (500, "INTERNAL_ERROR"),
        }[fault]
        error(response, status, code)
        assert adapter.generate.await_count == read_number - 1
        assert "private-snapshot-location" not in caplog.text + response.text
        assert body(await http.post(PATH, json=REQUEST))["source"] == "snapshot"
