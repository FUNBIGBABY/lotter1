"""AI08 end-to-end admission and tool boundary. Only intercepted HTTP and disposable ledgers."""

import json
from dataclasses import replace
from itertools import combinations

import httpx
import pytest
from pydantic import ValidationError

from app import solve_engine
from app.agent_engine import BoundDelivery
from app.assistant_models import SuggestionInput, SuggestionResult, prepare
from app.conversation_models import ConversationTurn
from app.conversation_store import LABELS, REQUEST_ONLY, read_turn
from app.personal_budget import PersonalBudget
from app.service import ApiError
from app.solve_engine import build_solution, checked_solution
from app.ticket_solver import solve
from tests.test_agent_engine import AVOID, GEN, LOOKUP, deliver, reply
from tests.test_agent_modes import session
from tests.test_assistant_analysis import history
from tests.test_deepseek_trial import anyio_backend, offline


def rule(kind, *values, target=0, soft=False):
    return dict(kind=kind, values=list(values), target=target, soft=soft)


QUESTION = "请避开上期，给我五注三奇三偶，和值95到105，两两最多重两红，蓝球不同。尽量都带红球10。"
RULES = [rule("odd", 3), rule("sum", 95, 105), rule("overlap", 2), rule("distinct_blue"),
         rule("avoid_previous"), rule("keep_red", 10, soft=True)]
CALL = ("generate", "generate_tickets", {"count": 5})
COMMENT = "整组重合上限会进一步缩小各注的可选范围。"


def payload(mode="smart", rules=None, count=5):
    data = AVOID | dict(tool_task=None, message=QUESTION, agent_mode=mode, count=count if count > 1 else None,
                        solve_spec=dict(count=count, rules=rules or RULES))
    if mode is None:
        data.update(message="", question_consent=None, provider_consent=None, analysis_consent=None)
    return data


async def submit(service, request, key, data, guard=lambda: None):
    return await deliver(service, request, key, data, before_generate=guard)


def check_group(card):
    result = card.solve_result
    assert result.previous_issue == "2026141" and result.previous.blue == 1
    assert result.met == [True] * 5 + [False]
    assert card.candidate is card.reference is card.tool_result is card.history_result is None
    assert not card.simulated and len(card.candidates) == 5
    assert len({p.blue for p in card.candidates}) == 5
    assert all(len(set(a.reds).intersection(b.reds)) <= 2 for a, b in combinations(card.candidates, 2))
    for pick in card.candidates:
        assert 95 <= sum(pick.reds) <= 105 and sum(n % 2 for n in pick.reds) == 3
        assert set(result.previous.reds).isdisjoint(pick.reds) and pick.blue != result.previous.blue


@pytest.mark.anyio
@pytest.mark.parametrize("stopped,disconnects", [(True, []), (False, [True]), (False, [False, True])])
async def test_local_stop_or_disconnect_withholds_card_without_spending(offline, stopped, disconnects):
    service, request, key = session()
    request.state.stop_requested = lambda: stopped
    request.is_disconnected.side_effect = disconnects
    with pytest.raises(ApiError, match="REQUEST_STOPPED"):
        await submit(service, request, key, payload(None))
    assert service.meter.totals().charged_units == 0
    offline.assert_not_called()


@pytest.mark.anyio
async def test_local_solution_survives_zero_provider_budget_and_does_not_spend(offline):
    service, request, key = session()
    service.runtime.deepseek_budget.day_limit = 0
    data = payload(None)
    card = await submit(service, request, key, data)
    check_group(card)
    assert card.solve_result.requests == 0 and not card.solve_result.fallback
    assert service.meter.totals().charged_units == 0
    with pytest.raises(ApiError, match="REQUEST_COMPLETED"):
        await submit(service, request, key, data)
    offline.assert_not_called()
    assert PersonalBudget().snapshot()["attempts"] == 0


@pytest.mark.anyio
@pytest.mark.parametrize("mode,total", [("quick", 1), ("smart", 2), ("deep", 2)])
async def test_consent_authorizes_only_the_confirmed_group_and_optional_comment(offline, mode, total):
    service, request, key = session()
    offline.side_effect = [reply(CALL), reply(answer=COMMENT)]
    data = payload(mode)
    card = await submit(service, request, key, data)
    check_group(card)
    assert card.solve_result.requests == total and not card.solve_result.fallback
    assert (COMMENT in card.explanation) == (total == 2)
    first = json.loads(offline.call_args_list[0].args[0].content)
    assert '{"count":5}' in first["messages"][0]["content"]
    function, = first["tools"]
    assert function["function"]["name"] == "generate_tickets"
    assert function["function"]["parameters"]["properties"] == {"count": {"type": "integer", "enum": [5]}}
    assert json.loads(first["messages"][1]["content"]) == dict(question=QUESTION, count=5, rules=RULES)
    if total == 2:
        second = json.loads(offline.call_args.args[0].content)
        assert "tools" not in second and first["messages"] == second["messages"][:2]
        assert ("reasoning_content" in second["messages"][2]) == (mode == "deep")
        assert json.loads(second["messages"][3]["content"]) == dict(
            tickets=[pick.model_dump() for pick in card.candidates], met=card.solve_result.met)
    for call in offline.call_args_list:
        wire = call.args[0].content.decode()
        assert all(word not in wire for word in (key, str(request.state.request_id), data["issue"], data["from_issue"],
                                                   data["to_issue"], "red_counts", "draft_version", "context_id"))
    assert all(word not in card.model_dump_json() for word in (QUESTION, "private-reasoning", "tool_calls"))
    with pytest.raises(ApiError, match="REQUEST_COMPLETED"):
        await submit(service, request, key, data)
    assert offline.call_count == PersonalBudget().snapshot()["attempts"] == total


@pytest.mark.anyio
@pytest.mark.parametrize("mode", [None, "smart"])
async def test_single_ticket_stays_a_single_card(offline, mode):
    data = payload(mode, [rule("zones", 2, 2, 2), rule("run", 1)], 1)
    if mode:
        data["message"] = "给我一注，每区两个，别有连号"
    offline.side_effect = [reply(("one", "generate_tickets", {"count": 1})), reply(answer=COMMENT)]
    card = await submit(*session(), data)
    assert card.candidates is None and card.reference.candidate == card.candidate
    assert card.solve_result.met == [True, True] and card.solve_result.previous is None
    assert offline.call_count == (2 if mode else 0)


@pytest.mark.anyio
@pytest.mark.parametrize("bad", [
    reply(GEN), reply(LOOKUP), reply(answer="已选好"), reply(CALL, CALL),
    reply(("a", "generate_tickets", {})), reply(("a", "generate_tickets", {"count": 3})),
    reply(("a", "generate_tickets", {"count": 5.0})),
    reply(("a", "generate_tickets", {"count": "5"})),
    reply(("a", "generate_tickets", {"count": 5, "rules": []})),
])
async def test_unapproved_or_repeated_call_is_not_executed(offline, bad):
    offline.side_effect = [bad]
    with pytest.raises(ApiError, match="TOOL_UNAVAILABLE"):
        await submit(*session(), payload())
    assert offline.call_count == PersonalBudget().snapshot()["attempts"] == 1


@pytest.mark.anyio
@pytest.mark.parametrize("cause,code", [
    ("conflict", "SOLVE_CONFLICT"), ("limit", "SOLVE_LIMIT"), ("previous", "PREVIOUS_UNAVAILABLE"),
    ("missing_rule", "INVALID_QUERY"), ("stopped", "REQUEST_STOPPED"), ("guard", "INVALID_QUERY"),
])
async def test_admission_precedes_any_billable_request(offline, monkeypatch, cause, code):
    service, request, key = session()
    view = history()
    service = replace(service, load=lambda: (view, False))
    data = payload()
    if cause == "conflict":
        data = payload(rules=[*RULES, rule("keep_red", 8, 16, 21)])
    elif cause == "limit":
        monkeypatch.setattr(solve_engine, "solve", lambda *a, **kw: solve(*a, max_nodes=1, **kw))
    elif cause == "previous":
        view.current.gap_before = True
    elif cause == "missing_rule":
        data = payload(rules=[rule("odd", 3)])
    elif cause == "stopped":
        request.state.stop_requested = lambda: True
    with pytest.raises(ApiError, match=code) as exc:
        await submit(service, request, key, data, guard=None if cause == "guard" else lambda: None)
    if cause in ("conflict", "limit"):
        assert exc.value.problem.retryable == (cause == "limit")
    offline.assert_not_called()
    assert PersonalBudget().snapshot()["attempts"] == service.meter.totals().failed == 0


@pytest.mark.anyio
@pytest.mark.parametrize("second", [
    reply(CALL), reply(answer="红球十必出"), reply(answer="都满足了所有偏好。"),
    reply(answer=COMMENT, extra={"tickets": []}), httpx.ReadTimeout("uncertain"),
])
async def test_optional_comment_cannot_modify_a_verified_group(offline, second):
    offline.side_effect = [reply(CALL), second]
    card = await submit(*session(), payload())
    check_group(card)
    assert card.solve_result.fallback and card.solve_result.requests == offline.call_count == 2
    assert "\n" not in card.explanation and "必出" not in card.explanation
    assert PersonalBudget().snapshot()["held_micro_cny"] == (32768 if isinstance(second, Exception) else 0)


@pytest.mark.anyio
@pytest.mark.parametrize("code", ["STALE_ISSUE", "STALE_GENERATION", "VERSION_CONFLICT", "REQUEST_STOPPED"])
async def test_stale_scope_blocks_second_send_and_delivery(offline, code):
    view = history()
    service, request, key = session()

    def change(_):
        if code == "STALE_ISSUE":
            view.current = None
        elif code == "STALE_GENERATION":
            view.generation += 1
        return reply(CALL)

    def guard():
        if offline.call_count and code == "VERSION_CONFLICT":
            raise ApiError(409, code, "会话已变化")

    request.state.stop_requested = lambda: offline.call_count and code == "REQUEST_STOPPED"
    offline.side_effect = change
    with pytest.raises(ApiError, match=code):
        await submit(replace(service, load=lambda: (view, False)), request, key, payload(), guard)
    assert offline.call_count == PersonalBudget().snapshot()["attempts"] == 1


@pytest.mark.parametrize("change", [
    dict(count=2), dict(analysis_consent=None), dict(agent_mode=None), dict(question_consent=None),
    dict(provider_consent=None), dict(tool_task="generate_ticket"),
    dict(history_query=dict(metric="overview", color="both", number=None, baseline=None)),
])
def test_paid_and_local_instructions_are_not_interchangeable(change):
    with pytest.raises(ValidationError):
        SuggestionInput.model_validate(payload() | change)


def test_recheck_before_delivery_rejects_tampered_solver_receipt():
    data = SuggestionInput.model_validate(payload())
    view = history()
    ctx = prepare(view, data)
    plan = build_solution(view, data, ctx, 0)
    ctx = replace(ctx, solve_plan=plan)
    receipt = BoundDelivery("generate_tickets", 2, COMMENT)
    for change in (dict(met=(True,) * len(plan.met)), dict(tickets=plan.tickets[:-1]),
                   dict(tickets=plan.tickets[:-1] + (plan.tickets[0],))):
        with pytest.raises(ApiError, match="TOOL_UNAVAILABLE"):
            checked_solution(replace(ctx, solve_plan=replace(plan, **change)), receipt)
    for bad in (replace(receipt, requests=1), replace(receipt, tool="generate_ticket"), replace(receipt, requests=3)):
        with pytest.raises(ApiError, match="TOOL_UNAVAILABLE"):
            checked_solution(ctx, bad)


@pytest.mark.anyio
async def test_archived_group_omits_prompt_and_rechecks_all_saved_numbers(offline):
    offline.side_effect = [reply(CALL), reply(answer=COMMENT)]
    data = SuggestionInput.model_validate(payload())
    card = await submit(*session(), payload())
    saved = data.model_copy(update={"message": "", **dict.fromkeys(REQUEST_ONLY)})
    label = LABELS["ask"]
    turn = ConversationTurn(version=1, label=label, suggestion=saved, result=card)
    user = (1, "user", label, data.issue)
    response = (2, "assistant", card.explanation, data.issue)
    stored = turn.model_dump_json(exclude={"suggestion": REQUEST_ONLY, "result": {"reference"}})
    assert all(word not in stored for word in (QUESTION, "private-reasoning", "solve_spec", "agent_mode"))
    check_group(read_turn(user, (*response, stored), 1).result)
    tampered = json.loads(stored)
    picks = tampered["result"]["candidates"]
    picks[-1]["blue"] = picks[0]["blue"]
    with pytest.raises(ValueError):
        read_turn(user, (*response, json.dumps(tampered)), 1)
    with pytest.raises(ValidationError):
        SuggestionResult.model_validate(card.model_dump() | dict(simulated=True))
    assert offline.call_count == 2
