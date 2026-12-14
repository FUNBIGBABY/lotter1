"""I02 visitor identity, budget and reservation semantics across the HTTP boundary."""

import asyncio
import logging
from contextlib import asynccontextmanager
from datetime import datetime
from unittest.mock import AsyncMock, patch
from uuid import UUID, uuid4

import httpx
import pytest

from app.assistant_models import MockAdapter
from app.assistant_quota import MemoryLedger, Policy, QuotaService
from app.assistant_runtime import AssistantRuntime
from app.assistant_trial import options, trial_app
from app.main import create_app
from app.models import BEIJING
from app.source import Feed, sample_feed

pytestmark = pytest.mark.anyio
QUOTA, SUGGEST = "assistant/quota", "assistant/suggest"
REQUEST = dict(issue="2026142", generation=1, from_issue="2026139", to_issue="2026141",
               draft_version=1, action="complete", draft=None)
NOW = datetime(2026, 12, 14, 23, 59, tzinfo=BEIJING)


@pytest.fixture
def anyio_backend():
    return "asyncio"


def guest(app):
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1:8011/api/v1/")


@asynccontextmanager
async def trial(adapter, *, policy=Policy(), feed=None, service=None, timeout=8):
    runtime = AssistantRuntime(adapter, enabled=True, timeout_seconds=timeout)
    app = create_app(feed or sample_feed("before"), assistant=runtime, guest_secret=b"x" * 32,
                     quota=service or QuotaService(MemoryLedger(), policy, clock=lambda: NOW))
    async with app.router.lifespan_context(app), guest(app) as http:
        yield http, app, runtime


def body(response, status=200):
    assert response.status_code == status, response.text
    assert response.headers["cache-control"] == "no-store"
    data = response.json()
    assert UUID(data["request_id"]).version == 4 and response.headers["x-request-id"] == data["request_id"]
    return data


def error(response, status, code):
    data = body(response, status)
    assert set(data) == {"request_id", "error"}
    assert data["error"]["code"] == code


async def send(http, key=None, **changes):
    return await http.post(SUGGEST, json={**REQUEST, **changes}, headers={"Idempotency-Key": str(key or uuid4())})


async def check(http, remaining, pending=0, available=True):
    quota = body(await http.get(QUOTA))
    assert set(quota) == {"request_id", "limit", "remaining", "pending", "resets_at", "budget_available", "enabled"}
    assert (quota["remaining"], quota["pending"], quota["budget_available"]) == (remaining, pending, available)
    return quota


async def test_trial_cookie_required_quota_before_sending_and_public_routes_after_exhaustion(caplog):
    caplog.set_level(logging.INFO, logger="app.assistant_http")
    app = trial_app(options(["--enable", "--guest-limit", "1", "--budget-units", "20",
                             "--reserve-units", "2", "--charge-units", "1"]))
    async with app.router.lifespan_context(app), guest(app) as http:
        error(await send(http), 409, "GUEST_REQUIRED")
        error(await http.get(QUOTA + "?limit=99"), 422, "INVALID_QUERY")
        first = await http.get(QUOTA)
        assert body(first)["limit"] == 1 and first.json()["enabled"] is True
        cookie = first.headers["set-cookie"].lower()
        assert "httponly" in cookie and "samesite=strict" in cookie and "path=/api/v1/assistant" in cookie
        (name, token), = first.cookies.items()
        key, private = uuid4(), "私密指令 visitor@example.invalid"
        forged = ("a" if token[0] != "a" else "b") + token[1:]
        rejected = await http.post(SUGGEST, json=REQUEST,
                                   headers={"Cookie": f"{name}={forged}", "Idempotency-Key": str(key)})
        error(rejected, 409, "GUEST_REQUIRED")
        await check(http, 1)
        response = await send(http, key, message=private)
        assert body(response)["candidate"] and response.json()["request_id"] != str(key)
        duplicate = await send(http, key, action="analyze")
        error(duplicate, 409, "REQUEST_COMPLETED")
        error(await send(http), 429, "QUOTA_EXHAUSTED")
        await check(http, 0)
        assert body(await http.get("state"))["current_issue"]["code"] == REQUEST["issue"]
        for secret in (str(key), token, forged, private):
            assert secret not in caplog.text + first.text + response.text + duplicate.text


async def test_same_visitor_and_idempotency_survive_restarting_an_app_with_shared_ledger_and_secret():
    ledger = MemoryLedger()
    args = options(["--enable", "--postgres", "--guest-limit", "1"])
    key = uuid4()
    app = trial_app(args, ledger, b"x" * 32)
    async with app.router.lifespan_context(app), guest(app) as http:
        await check(http, 1)
        body(await send(http, key))
        cookies = http.cookies
    restarted = trial_app(args, ledger, b"x" * 32)
    async with restarted.router.lifespan_context(restarted), guest(restarted) as http:
        http.cookies.update(cookies)
        await check(http, 0)
        error(await send(http, key), 409, "REQUEST_COMPLETED")
        error(await send(http), 429, "QUOTA_EXHAUSTED")
    rotated = trial_app(args, ledger, b"y" * 32)
    async with rotated.router.lifespan_context(rotated), guest(rotated) as http:
        http.cookies.update(cookies)
        error(await send(http, key), 409, "GUEST_REQUIRED")


async def test_validation_errors_reserve_nothing_and_do_not_burn_the_key():
    adapter = AsyncMock()
    adapter.generate.side_effect = MockAdapter().generate
    async with trial(adapter, policy=Policy(guest_limit=1, budget_units=2)) as (http, _, _):
        await check(http, 1)
        key = uuid4()
        duplicate = [("Idempotency-Key", str(key)), ("Idempotency-Key", str(uuid4()))]
        for headers in ({}, {"Idempotency-Key": "invalid"}, {"Idempotency-Key": str(UUID(int=0))}, duplicate):
            error(await http.post(SUGGEST, json=REQUEST, headers=headers), 422, "INVALID_QUERY")
        error(await send(http, key, charged_units=0), 422, "INVALID_QUERY")
        error(await send(http, key, issue="2026141"), 409, "STALE_ISSUE")
        await check(http, 1)
        adapter.generate.assert_not_awaited()
        assert body(await send(http, key))["candidate"]
        adapter.generate.assert_awaited_once()


async def test_in_flight_reservation_blocks_duplicate_guest_and_global_overspend_until_settlement():
    entered, release = asyncio.Event(), asyncio.Event()

    async def hold(context):
        entered.set()
        await release.wait()
        return await MockAdapter().generate(context)

    adapter = AsyncMock()
    adapter.generate.side_effect = hold
    async with trial(adapter, policy=Policy(guest_limit=1, budget_units=3)) as (http, app, _), guest(app) as other:
        key = uuid4()
        await check(http, 1)
        pending = asyncio.create_task(send(http, key))
        try:
            await asyncio.wait_for(entered.wait(), 3)
            await check(http, 0, pending=1, available=False)
            await check(other, 1, available=False)
            error(await send(http, key), 409, "REQUEST_PENDING")
            error(await send(http), 429, "QUOTA_EXHAUSTED")
            error(await send(other, key), 429, "BUDGET_EXHAUSTED")
            adapter.generate.assert_awaited_once()
        finally:
            release.set()
            first = await asyncio.wait_for(pending, 3)
        assert body(first)["candidate"]
        # A bill of one releases the second reserved unit. The same UUID
        # from another visitor identifies a different request.
        await check(other, 1)
        assert body(await send(other, key))["candidate"]
        assert adapter.generate.await_count == 2
        await check(other, 0, available=False)
        await check(http, 0, available=False)


@pytest.mark.parametrize("scenario, status, code, pending, available", [
    ("unavailable", 503, "ASSISTANT_UNAVAILABLE", 0, True),
    ("invalid", 502, "INVALID_SUGGESTION", 0, False),
    ("miscount", 502, "INVALID_SUGGESTION", 0, False),
    ("timeout", 504, "ASSISTANT_TIMEOUT", 1, False),
    ("unknown", 503, "ASSISTANT_UNAVAILABLE", 1, False),
])
async def test_failed_suggestions_and_unconfirmed_costs_are_distinct(scenario, status, code, pending, available):
    adapter = AsyncMock()
    adapter.generate.side_effect = (RuntimeError("unknown cost") if scenario == "unknown"
                                    else MockAdapter(scenario).generate)
    timeout = 0.1 if scenario == "timeout" else 8
    async with trial(adapter, policy=Policy(guest_limit=2, budget_units=2), timeout=timeout) as (http, _, _):
        key = uuid4()
        await check(http, 2)
        error(await send(http, key), status, code)
        await check(http, 2 - pending, pending, available)
        error(await send(http, key), 409, "REQUEST_UNCERTAIN" if pending else "REQUEST_FAILED")
        adapter.generate.assert_awaited_once()
        adapter.generate.side_effect = MockAdapter().generate
        if available:
            assert body(await send(http))["candidate"]
            await check(http, 1, available=False)
        else:
            error(await send(http), 429, "BUDGET_EXHAUSTED")
            adapter.generate.assert_awaited_once()


async def test_completed_model_work_across_cutoff_costs_budget_but_not_guest_quota():
    active = sample_feed("before")
    feed = Feed("sample", lambda: active.read(), lambda: active.now())

    async def advance(context):
        nonlocal active
        active = sample_feed("waiting")
        return await MockAdapter().generate(context)

    adapter = AsyncMock()
    adapter.generate.side_effect = advance
    async with trial(adapter, policy=Policy(guest_limit=1, budget_units=2), feed=feed) as (http, _, _):
        await check(http, 1)
        error(await send(http), 409, "STALE_ISSUE")
        await check(http, 1, available=False)


@pytest.mark.parametrize("stop", [True, False], ids=["stop", "cutoff"])
async def test_settlement_itself_can_span_a_stop_or_cutoff_without_costing_the_guest_a_turn(stop):
    active = sample_feed("before")
    feed = Feed("sample", lambda: active.read(), lambda: active.now())
    service = QuotaService(MemoryLedger(), Policy(guest_limit=1, budget_units=2))
    finish = service.finish
    loop = asyncio.get_running_loop()

    def change_during_commit(*args):
        nonlocal active
        assert finish(*args)
        if stop:
            loop.call_soon_threadsafe(runtime.set_enabled, False)
        else:
            active = sample_feed("waiting")
        return True

    async with trial(MockAdapter(), feed=feed, service=service) as (http, _, runtime):
        await check(http, 1)
        with patch.object(service, "finish", side_effect=change_during_commit):
            response = await send(http)
        error(response, 503 if stop else 409, "ASSISTANT_DISABLED" if stop else "STALE_ISSUE")
        await check(http, 1, available=False)


async def test_busy_releases_both_reservations_but_disable_during_a_call_leaves_cost_pending():
    entered = asyncio.Event()

    async def hold(_context):
        entered.set()
        await asyncio.Event().wait()

    adapter = AsyncMock()
    adapter.generate.side_effect = hold
    async with trial(adapter, policy=Policy(guest_limit=2, budget_units=4)) as (http, _, runtime):
        await check(http, 2)
        key = uuid4()
        pending = asyncio.create_task(send(http, key))
        try:
            await asyncio.wait_for(entered.wait(), 3)
            error(await send(http), 503, "ASSISTANT_BUSY")
            await check(http, 1, pending=1)
        finally:
            runtime.set_enabled(False)
            response = await asyncio.wait_for(pending, 3)
        error(response, 503, "ASSISTANT_DISABLED")
        assert (await check(http, 1, pending=1))["enabled"] is False
        runtime.set_enabled(True)
        error(await send(http, key), 409, "REQUEST_UNCERTAIN")
        adapter.generate.assert_awaited_once()


async def test_outage_before_call_or_at_settlement_never_bypasses_meter_or_discloses_a_result(caplog):
    ledger = MemoryLedger()
    service = QuotaService(ledger, clock=lambda: NOW)
    adapter = AsyncMock()
    adapter.generate.side_effect = MockAdapter().generate
    async with trial(adapter, service=service) as (http, _, _):
        key = uuid4()
        assert (await check(http, 3))["resets_at"] == "2026-12-15T00:00:00+08:00"
        with patch.object(ledger, "transaction", side_effect=OSError("private-ledger-location")):
            for response in (await http.get(QUOTA), await send(http, key)):
                error(response, 503, "QUOTA_UNAVAILABLE")
                assert "private-ledger-location" not in caplog.text + response.text
            adapter.generate.assert_not_awaited()
            assert body(await http.get("state"))["current_issue"]["code"] == REQUEST["issue"]
        with patch.object(service, "finish", return_value=False):
            error(await send(http, key), 503, "QUOTA_UNAVAILABLE")
        await check(http, 2, pending=1)
        error(await send(http, key), 409, "REQUEST_PENDING")
        adapter.generate.assert_awaited_once()
