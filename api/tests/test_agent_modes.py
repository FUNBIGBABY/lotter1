"""AI04. All external traffic is intercepted and both ledgers are disposable."""

import json
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx
import pytest
from pydantic import ValidationError
from starlette.requests import Request

from app.agent_modes import MODES
from app.assistant_http import AssistantService
from app.assistant_models import SuggestionInput
from app.assistant_quota import MemoryLedger, Policy, QuotaService
from app.assistant_report import TrialReport, as_text
from app.conversations import StopSignals
from app.deepseek_budget import BudgetError, DeepSeekBudget
from app.deepseek_trial import live_runtime
from app.personal_budget import PersonalBudget
from app.service import ApiError
from tests import desktop
from tests.serve_personal import personal_assistant
from tests.test_assistant_analysis import ADVANCED, history
from tests.test_assistant_questions import ASK, response
from tests.test_conversations import ROOT, error, trial
from tests.test_deepseek_trial import ORIGIN, anyio_backend, offline


def session(*, personal=True):
    key = str(uuid4())
    request = Request(dict(type="http", path="/", scheme="http", query_string=b"", headers=[
        (b"idempotency-key", key.encode()), (b"origin", ORIGIN.encode()), (b"host", ORIGIN[7:].encode()),
    ], state=dict(request_id=uuid4(), live_personal=True)))
    request.is_disconnected = AsyncMock(return_value=False)
    meter = QuotaService(MemoryLedger(), Policy(None, None, reserve_units=1))
    return AssistantService(live_runtime(personal=personal), lambda: (history(), False), "snapshot", meter), request, key


def test_desktop_enables_personal_budget_only_with_legacy_marker(monkeypatch, offline):
    monkeypatch.setenv("DEEPSEEK_API_KEY", "offline-test-credential")
    assert desktop.assistant().deepseek_budget is None
    old = DeepSeekBudget()
    old.settle(old.reserve(), prompt_tokens=8, completion_tokens=1)
    assert type(personal_assistant(True).deepseek_budget) is DeepSeekBudget
    runtime = desktop.assistant()
    assert isinstance(runtime.deepseek_budget, PersonalBudget)
    assert runtime.deepseek_budget.snapshot()["spending"]["legacy_estimated"] == 24
    assert personal_assistant(True, live=True).deepseek_budget.snapshot()["spending"]["day_attempts"] == 0
    assert old.snapshot()["remaining_attempts"] == 49
    offline.assert_not_called()


@pytest.mark.parametrize("changes", [
    {"agent_mode": "invalid"}, {"agent_mode": True}, {"agent_mode": "smart", "provider_consent": None},
    {"message": "问" * 257}, {"agent_mode": "deep", "message": "问" * 2001},
    {"agent_mode": "deep", "message": "问" * 400 + "我的密码"}, {"agent_mode": "smart", "step": 2},
])
def test_mode_never_authorizes_private_text_or_user_defined_steps(changes):
    with pytest.raises(ValidationError):
        SuggestionInput.model_validate(ASK | changes)


@pytest.mark.anyio
@pytest.mark.parametrize("personal,mode", [(False, "smart"), (True, None)])
async def test_stale_mode_rejected_before_payment(offline, personal, mode):
    service, request, key = session(personal=personal)
    data = SuggestionInput.model_validate(ASK | dict(agent_mode=mode))
    with pytest.raises(ApiError, match="INVALID_QUERY"):
        async with service.suggest(request, data, bytes(32), key):
            pytest.fail("stale confirmation")
    assert service.runtime.deepseek_budget.snapshot()["attempts"] == 0
    offline.assert_not_called()


@pytest.mark.anyio
@pytest.mark.parametrize("mode", MODES)
async def test_confirmed_mode_receipt_and_duplicate(offline, mode):
    service, request, key = session()
    subject = bytes(32)
    before = service.remaining(request, subject)
    assert before.lifetime_remaining is None and before.spending.day_remaining == 2_000_000
    answer = "不同区间可以有多种搭配。" * 35
    message = "请分析这批号码的搭配。" + "请举例。" * (60 if mode == "quick" else 450)
    data = SuggestionInput.model_validate(ADVANCED | dict(agent_mode=mode, message=message))
    offline.side_effect = [response(None, answer)]
    async with service.suggest(request, data, subject, key) as result:
        assert result.explanation == answer
        service.references.attach(result, "temporary:test", subject, service.runtime.epoch)
        assert result.reference.answer == answer[:96]
    with pytest.raises(ApiError):
        async with service.suggest(request, data, subject, key):
            pytest.fail("duplicate charge")
    assert offline.call_count == 1
    wire = json.loads(offline.call_args.args[0].content)
    assert key not in str(wire) and "agent_mode" not in str(wire)
    assert wire["max_tokens"] == MODES[mode].output_tokens
    assert wire["thinking"]["type"] == ("enabled" if mode == "deep" else "disabled")
    after = service.remaining(request, subject).spending
    assert after.day_attempts == after.month_attempts == 1
    assert after.day_estimated == after.month_estimated == 300 * 2 + 64 * 8
    assert after.day_remaining == before.spending.day_limit - after.day_estimated
    assert after.pending == after.day_held == after.month_held == 0
    report = TrialReport(service.meter, service.runtime, conversations=True).snapshot()
    assert "今日已请求 1 次" in as_text(report) and message not in str(report)


@pytest.mark.anyio
@pytest.mark.parametrize("checks,sent", [([True], False), ([False, True], False), ([False, False, True], True)])
async def test_stop_withholds_card_only_dispatched_work_can_cost_money(offline, checks, sent):
    service, request, key = session()
    request.is_disconnected.side_effect = checks
    offline.side_effect = [response()]
    data = SuggestionInput.model_validate(ASK | dict(agent_mode="smart"))
    with pytest.raises(ApiError, match="REQUEST_STOPPED"):
        async with service.suggest(request, data, bytes(32), key):
            pytest.fail("stopped card")
    spending = service.remaining(request, bytes(32)).spending
    assert spending.day_attempts == offline.call_count == int(sent)
    assert spending.day_estimated == (1112 if sent else 0)
    assert spending.day_held == 0


@pytest.mark.anyio
async def test_timeout_held_and_never_retried(offline):
    service, request, key = session()
    offline.side_effect = httpx.ReadTimeout("offline")
    data = SuggestionInput.model_validate(ASK | dict(agent_mode="deep"))
    with pytest.raises(ApiError, match="ASSISTANT_TIMEOUT"):
        async with service.suggest(request, data, bytes(32), key):
            pytest.fail("timed out")
    spending = service.remaining(request, bytes(32)).spending
    assert spending.day_attempts == spending.pending == offline.call_count == 1
    assert spending.day_held == spending.month_held == 57344
    assert PersonalBudget().snapshot()["spending"] == spending.model_dump()


def test_simulated_tool_result_is_a_second_step_of_one_task(offline):
    # No tool is exposed over HTTP yet. Two scripted model turns bracket a
    # local read. Pass only the verified tool result into the second turn.
    budget = PersonalBudget()
    task = str(uuid4())

    def simulated_model(step, message):
        ticket = budget.reserve(task_id=task, mode="smart", step=step)
        budget.mark_sent(ticket)
        if step == 1:
            assert message == "上期蓝球是多少"
            result = {"tool": "last_verified_blue"}
        else:
            result = f"上期蓝球为 {message['blue']:02}。"
        budget.settle(ticket, prompt_tokens=100 * step, completion_tokens=25)
        return result

    call = simulated_model(1, "上期蓝球是多少")
    assert call == {"tool": "last_verified_blue"}
    last = history().history[-1]
    assert last.result_state == "verified"
    answer = simulated_model(2, {"blue": last.blue})
    assert answer == f"上期蓝球为 {last.blue:02}。"
    assert budget.snapshot()["spending"]["day_estimated"] == 1000
    with pytest.raises(BudgetError):
        simulated_model(3, {})
    assert budget.snapshot()["attempts"] == 2
    offline.assert_not_called()


def test_stop_signal_bound_to_login_and_key_and_expires(monkeypatch):
    clock = [12]
    monkeypatch.setattr("app.conversations.monotonic", lambda: clock[0])
    signals = StopSignals()
    key = str(uuid4())
    signals.stop(b"login", key)
    assert signals.stopped(b"login", key)
    assert not signals.stopped(b"other", key)
    assert not signals.stopped(b"login", str(uuid4()))
    clock[0] += 181
    assert not signals.stopped(b"login", key)


@pytest.mark.anyio
async def test_legacy_account_cannot_stop_personal_requests(trial):
    response = await trial.http.post(ROOT + "/stop", headers={"Idempotency-Key": str(uuid4())})
    error(response, 422, "INVALID_QUERY")
    trial.adapter.generate.assert_not_called()


@pytest.mark.anyio
async def test_explicit_stop_during_generation_can_settle_but_not_deliver(offline):
    service, request, key = session()
    signals = StopSignals()
    request.state.stop_requested = lambda: signals.stopped(b"login", key)

    def stop_before_reply(_request):
        signals.stop(b"login", key)
        return response()

    offline.side_effect = stop_before_reply
    data = SuggestionInput.model_validate(ASK | dict(agent_mode="smart"))
    with pytest.raises(ApiError, match="REQUEST_STOPPED"):
        async with service.suggest(request, data, bytes(32), key):
            pytest.fail("must not append stopped answer")
    assert service.remaining(request, bytes(32)).spending.day_estimated == 1112
    assert offline.call_count == 1
