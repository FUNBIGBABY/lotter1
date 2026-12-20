"""Private, paid interpretation only. ASGI, synthetic login and MockTransport; never a live provider."""

import asyncio
import json
import secrets
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import httpx
import pytest

from app.assistant_quota import MemoryLedger
from app.auth_store import Grant
from app.deepseek_budget import DeepSeekBudget
from app.deepseek_transport import MODEL
from app.deepseek_trial import live_runtime
from app.personal import personal_app
from app.source import Feed
from tests.test_conversations import ROOT, body, error, trial
from tests.test_deepseek_trial import ORIGIN, anyio_backend, offline

pytestmark = pytest.mark.anyio
PLAN, STOP = ROOT + "/plan", ROOT + "/stop"
INPUT = dict(message="帮忙凑两注，蓝球不能相同", agent_mode="smart", plan_consent=True, provider_consent="deepseek")
READY = dict(status="ready", periods=None, evidence=["蓝球不能相同"],
             spec=dict(count=2, rules=[dict(kind="distinct_blue", values=[], soft=False, target=0)]))


PROPOSAL = dict(status="ready", periods=None, count=2,
                rules=[dict(kind="distinct_blue", targets=[0], values=[], soft=False, sources=[2])])


def reply(result=PROPOSAL):
    return httpx.Response(200, json=dict(
        model=MODEL, usage=dict(prompt_tokens=350, completion_tokens=85),
        choices=[dict(finish_reason="stop", message=dict(role="assistant", content=json.dumps(result)))]))


def patch_replies(first, *edits):
    """Respond only with the expected edits. Echo the per-request revision, never derive the answer."""
    async def respond(request):
        user = json.loads(json.loads(request.content)["messages"][1]["content"])
        if "feedback" not in user:
            return reply(first)
        return reply(dict(status="patch", revision=user["feedback"]["patch"]["revision"], edits=list(edits)))
    return respond


@pytest.fixture
async def site(offline, tmp_path, monkeypatch):
    sessions = {}
    store, sheets, read = Mock(), Mock(), Mock()

    def login(owner):
        token = secrets.token_urlsafe(32)
        sessions[token] = owner
        return Grant(token, None, owner.email)

    store.personal_login.side_effect = login
    store.session.side_effect = sessions.get
    sheets.payload_mac.return_value = b"t" * 32
    monkeypatch.setattr("app.personal.PostgresLedger", lambda pool: MemoryLedger())
    runtime = live_runtime(personal=True)
    app = personal_app(origin=ORIGIN, feed=Feed("snapshot", read, Mock()), auth_store=store, sheets=sheets,
                       assistant=runtime, public=tmp_path, owner_id=uuid4(), csrf_secret=b"z" * 32, updates=Mock())
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=ORIGIN + "/api/v1/",
    ) as http:
        csrf = (await http.get("session", headers={"X-Shicai-Personal": "1"})).json()["csrf"]
        key = str(uuid4())
        http.headers.update({"Origin": ORIGIN, "X-CSRF-Token": csrf, "Idempotency-Key": key})
        yield SimpleNamespace(http=http, sessions=sessions, key=key, runtime=runtime, budget=runtime.deepseek_budget,
                              report=app.state.assistant_report, gate=app.state.account_rollout)
        # The request is independent of login history, current issue, drafts and preferences.
        read.assert_not_called()
        assert all(call[0] == "payload_mac" for call in sheets.method_calls)
        assert all(call.args[0] == b"account-assistant-ledger" for call in sheets.payload_mac.call_args_list)


@pytest.mark.parametrize("status", ["ready", "clarify", "unsupported"])
async def test_only_one_interpretation_no_history_or_extra_data(site, offline, status):
    result = READY if status == "ready" else dict(status=status, spec=None, periods=None, evidence=[])
    wire_reply = PROPOSAL if status == "ready" else dict(status=status, count=None, periods=None, rules=[])
    offline.side_effect = [reply(wire_reply)]
    response = body(await site.http.post(PLAN, json=INPUT))
    assert response == result | {"request_id": response["request_id"]}
    wire = json.loads(offline.call_args.args[0].content)
    assert json.loads(wire["messages"][1]["content"]) == {"clauses": {"1": "帮忙凑两注，", "2": "蓝球不能相同"}}
    assert site.key not in str(wire)
    error(await site.http.post(PLAN, json=INPUT), 409, "REQUEST_COMPLETED")
    assert offline.call_count == 1
    spending = body(await site.http.get(ROOT + "/quota"))["spending"]
    assert spending["day_attempts"] == spending["month_attempts"] == 1
    assert spending["day_estimated"] == 350 * 2 + 85 * 8 and spending["day_held"] == 0
    report = site.report.snapshot()
    assert report["ledger"]["success"] == 1 and report["http_process"]["requests"] == 2
    assert report["http_process"]["reasons"] == {"DUPLICATE": 1}
    assert INPUT["message"] not in str(report) and site.key not in str(report)


async def test_not_available_on_legacy_accounts(trial):
    res = await trial.http.post(PLAN, json=INPUT, headers={"Idempotency-Key": str(uuid4())})
    error(res, 422, "INVALID_QUERY")
    trial.adapter.generate.assert_not_called()


@pytest.mark.parametrize("legacy", [False, True])
async def test_no_consent_can_enable_missing_or_old_provider(site, offline, legacy):
    site.runtime.deepseek_budget = DeepSeekBudget() if legacy else None
    error(await site.http.post(PLAN, json=INPUT), 422, "INVALID_QUERY")
    assert site.report.snapshot()["ledger"]["reserved"] == 0
    offline.assert_not_called()


async def test_local_origin_login_consent_and_idempotency_before_any_spend(site, offline):
    http = site.http
    error(await http.post(PLAN, json=INPUT, headers={"X-CSRF-Token": "x"}), 403, "SESSION_CHANGED")
    assert (await http.post(PLAN, json=INPUT, headers={"Origin": "null"})).status_code == 403
    error(await http.post(PLAN + "?mode=quick", json=INPUT), 422, "INVALID_QUERY")
    error(await http.post(PLAN, json=INPUT, headers=[("Idempotency-Key", site.key)] * 2), 422, "INVALID_QUERY")
    for changes in (dict(provider_consent=None), dict(plan_consent=1), dict(agent_mode="unknown"),
                    dict(message="别发给模型，蓝球要偶数"), dict(message="我的邮箱是 test@example.invalid"),
                    dict(conversation_id=str(uuid4())), dict(draft={}), dict(memory_version=1)):
        error(await http.post(PLAN, json=INPUT | changes), 422, "INVALID_QUERY")
    site.gate.set_stage("import")
    error(await http.post(PLAN, json=INPUT), 503, "ACCOUNT_PAUSED")
    site.gate.set_stage("write")
    site.runtime.set_enabled(False)
    error(await http.post(PLAN, json=INPUT), 503, "ASSISTANT_DISABLED")
    assert site.report.snapshot()["ledger"]["success"] == site.budget.snapshot()["attempts"] == 0
    offline.assert_not_called()


async def test_stop_before_dispatch_and_after_login_revocation(site, offline):
    assert body(await site.http.post(STOP))["accepted"]
    error(await site.http.post(PLAN, json=INPUT), 409, "REQUEST_STOPPED")
    offline.assert_not_called()
    # A stale login can lose access while waiting on the provider's budget lock.
    reserve = site.budget.reserve

    def revoke(**kwargs):
        ticket = reserve(**kwargs)
        site.sessions.clear()
        return ticket

    site.budget.reserve = revoke
    error(await site.http.post(PLAN, json=INPUT, headers={"Idempotency-Key": str(uuid4())}), 409, "REQUEST_STOPPED")
    offline.assert_not_called()
    usage = site.budget.snapshot()
    assert usage["attempts"] == usage["pending"] == usage["held_micro_cny"] == 0


async def test_stop_during_provider_reservation_releases_unsent_hold(site, offline):
    loop = asyncio.get_running_loop()
    held, resume = asyncio.Event(), threading.Event()
    reserve = site.budget.reserve

    def pending(**kwargs):
        ticket = reserve(**kwargs)
        loop.call_soon_threadsafe(held.set)
        assert resume.wait(10)
        return ticket

    site.budget.reserve = pending
    first = asyncio.create_task(site.http.post(PLAN, json=INPUT))
    try:
        await asyncio.wait_for(held.wait(), 5)
        assert site.budget.snapshot()["held_micro_cny"] > 0
        assert body(await site.http.post(STOP))["accepted"]
    finally:
        resume.set()
    error(await first, 409, "REQUEST_STOPPED")
    assert site.budget.snapshot()["held_micro_cny"] == site.budget.snapshot()["attempts"] == 0
    assert site.report.snapshot()["ledger"]["failed"] == 1
    offline.assert_not_called()


async def test_duplicate_request_busy_and_stop_while_in_flight(site, offline):
    started, finish = asyncio.Event(), asyncio.Event()

    async def pause(request):
        started.set()
        await finish.wait()
        return reply()

    offline.side_effect = pause
    first = asyncio.create_task(site.http.post(PLAN, json=INPUT))
    try:
        await asyncio.wait_for(started.wait(), 5)
        error(await site.http.post(PLAN, json=INPUT), 409, "REQUEST_PENDING")
        error(await site.http.post(PLAN, json=INPUT, headers={"Idempotency-Key": str(uuid4())}),
              503, "ASSISTANT_BUSY")
        assert body(await site.http.post(STOP))["accepted"]
    finally:
        finish.set()
    error(await first, 409, "REQUEST_STOPPED")
    usage = site.budget.snapshot()
    assert usage["attempts"] == offline.call_count == 1 and usage["pending"] == 0
    assert usage["estimated_micro_cny"] > 0 and site.report.snapshot()["ledger"]["success"] == 0


async def test_malformed_delivery_spent_but_never_retried_or_returned(site, offline):
    offline.side_effect = [reply(PROPOSAL | dict(candidate={"blue": 4}))]
    error(await site.http.post(PLAN, json=INPUT), 502, "INVALID_SUGGESTION")
    error(await site.http.post(PLAN, json=INPUT), 409, "REQUEST_FAILED")
    assert offline.call_count == site.budget.snapshot()["failed"] == 1
    assert site.report.snapshot()["ledger"]["failed"] == 1


async def test_service_verifies_adapter_again(site, offline):
    site.runtime._adapter.generate = AsyncMock(return_value=READY | dict(evidence=["非用户原话"]))
    error(await site.http.post(PLAN, json=INPUT), 502, "INVALID_SUGGESTION")
    offline.assert_not_called()


async def test_quota_and_timeout_preserve_unconfirmed_spend(site, offline):
    site.budget.day_limit = 1
    error(await site.http.post(PLAN, json=INPUT), 429, "BUDGET_EXHAUSTED")
    offline.assert_not_called()
    site.budget.day_limit = 2_000_000
    site.http.headers["Idempotency-Key"] = str(uuid4())
    offline.side_effect = httpx.ReadTimeout("internal provider detail")
    error(await site.http.post(PLAN, json=INPUT), 504, "ASSISTANT_TIMEOUT")
    error(await site.http.post(PLAN, json=INPUT), 409, "REQUEST_UNCERTAIN")
    usage = site.budget.snapshot()
    assert offline.call_count == usage["attempts"] == usage["pending"] == 1 and usage["held_micro_cny"] > 0


@pytest.mark.parametrize(("bad", "reason"), [
    (None, "PLAN_ENVELOPE"),
    (PROPOSAL | dict(candidate=None), "PLAN_SCHEMA"),
    (PROPOSAL | dict(periods=18), "PLAN_SCOPE"),
    (PROPOSAL | dict(rules=[PROPOSAL["rules"][0] | dict(sources=[99])]), "PLAN_EVIDENCE"),
    (PROPOSAL | dict(rules=[PROPOSAL["rules"][0] | dict(targets=[1, 0])]), "PLAN_TARGET"),
    (PROPOSAL | dict(rules=[dict(kind="avoid_blue", targets=[0], values=[8], soft=False, sources=[2])]),
     "PLAN_BALL"),
    (PROPOSAL | dict(rules=[dict(kind="odd", targets=[0], values=[n], soft=False, sources=[2])
                            for n in (2, 3)]), "PLAN_MEASURE"),  # model invented the conflict
])
async def test_private_diagnostics_are_aggregate_only(site, offline, bad, reason):
    result = reply(bad)
    if bad is None:
        broken = result.json()
        broken["choices"][0]["message"]["content"] = "not JSON"
        result = httpx.Response(200, json=broken)
    offline.side_effect = [result]
    response = await site.http.post(PLAN, json=INPUT)
    error(response, 502, "INVALID_SUGGESTION")
    report = site.report.snapshot()
    assert report["http_process"]["reasons"] == {reason: 1}
    assert INPUT["message"] not in str(report) and "模型改写的文字" not in str(report)
    assert reason not in response.text
    assert offline.call_count == site.budget.snapshot()["failed"] == 1
