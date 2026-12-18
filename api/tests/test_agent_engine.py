"""Real task admission and tool loop over intercepted HTTP and a temporary ledger."""

import json
from dataclasses import replace

import httpx
import pytest
from pydantic import ValidationError

from app.agent_engine import Delivery, checked_delivery
from app.agent_tools import build_plan
from app.assistant_models import SuggestionInput, ToolResult, prepare
from app.personal_budget import PersonalBudget
from app.service import ApiError
from tests.test_agent_modes import session
from tests.test_assistant_analysis import ADVANCED, history
from tests.test_assistant_questions import PICK
from tests.test_deepseek_trial import anyio_backend, offline

SUBJECT = bytes(32)
SCOPE = "ordinary:test"
EMPTY = dict(reds=[], blue=None)
AVOID = ADVANCED | dict(message="给我一注，避开上期", agent_mode="smart", tool_task="avoid_previous",
                        draft=dict(pick=EMPTY, locked=EMPTY, excluded=dict(reds=[], blues=[])))
WHY = AVOID | dict(message="为什么这么选？", tool_task="explain_ticket")


def reply(*calls, answer=None, extra=None):
    message = {"role": "assistant", "reasoning_content": "private-reasoning"}
    if calls:
        message.update(content=None, tool_calls=[
            dict(type="function", id=i, function=dict(name=name, arguments=json.dumps(args)))
            for i, name, args in calls
        ])
    else:
        message["content"] = json.dumps({"answer": answer, **(extra or {})})
    return httpx.Response(200, json=dict(
        model="deepseek-flash", choices=[dict(message=message, finish_reason="tool_calls" if calls else "stop")],
        usage=dict(prompt_tokens=400, completion_tokens=100),
    ))


GEN = ("id1", "generate_ticket", {"style": "balanced"})
FACTS = ("id1", "get_ticket_facts", {"ticket_ref": "A"})
LOOKUP = ("read", "get_previous_draw", {})


async def deliver(service, request, key, data=AVOID, **kw):
    async with service.suggest(request, SuggestionInput.model_validate(data), SUBJECT, key, scope=SCOPE, **kw) as card:
        service.references.attach(card, SCOPE, SUBJECT, service.runtime.epoch)
        return card


@pytest.mark.anyio
@pytest.mark.parametrize("mode,first,total", [
    ("quick", [LOOKUP], 1), ("smart", [GEN], 1), ("smart", [LOOKUP, GEN], 1), ("deep", [LOOKUP], 2),
])
async def test_local_ticket_excludes_exact_previous_and_is_not_retried(offline, mode, first, total):
    service, request, key = session()
    offline.side_effect = [reply(*first), reply(GEN)]
    card = await deliver(service, request, key, AVOID | dict(agent_mode=mode))
    previous = history().history[-1]
    assert not set(card.candidate.reds).intersection(previous.reds) and card.candidate.blue != previous.blue
    assert card.tool_result.previous_issue == previous.code and previous.code in card.explanation
    assert card.tool_result.requests == offline.call_count == total
    assert card.tool_result.tools[-1] == "generate_ticket"
    first_body = json.loads(offline.call_args_list[0].args[0].content)
    assert {t["function"]["name"] for t in first_body["tools"]} == {"get_previous_draw", "generate_ticket"}
    assert key not in str(first_body) and previous.code not in str(first_body)
    if total == 2:
        second = json.loads(offline.call_args.args[0].content)
        assert [t["function"]["name"] for t in second["tools"]] == ["generate_ticket"]
        assert second["messages"][2]["reasoning_content"] == "private-reasoning"
        assert second["messages"][3]["tool_call_id"] == "read"
        assert json.loads(second["messages"][3]["content"]) == dict(
            previous_issue=previous.code, reds=previous.reds, blue=previous.blue)
    with pytest.raises(ApiError, match="REQUEST_COMPLETED"):
        await deliver(service, request, key, AVOID | dict(agent_mode=mode))
    assert PersonalBudget().snapshot()["attempts"] == total
    assert "private-reasoning" not in card.model_dump_json()
    assert service.meter.totals().success == 1


@pytest.mark.anyio
@pytest.mark.parametrize("second,backup,held", [
    (reply(answer="这是按你给出的条件组合的，历史出现次数只作参考。"), False, 0),
    (reply(answer="把蓝球换成 02 吧。"), True, 0),
    (reply(answer="和值与跨度居中，红球出现次数不偏不倚。"), True, 0),
    (reply(answer="这组跨度偏大，推荐换号。"), True, 0),
    (reply(answer="这注红球都是冷号。"), True, 0),
    (reply(answer="推荐另一注。", extra={"candidate": PICK}), True, 0),
    (reply(GEN), True, 0), (httpx.ReadTimeout("timeout"), True, 32768),
])
async def test_explanation_never_replaces_original_or_leaks_identity(offline, second, backup, held):
    service, request, key = session()
    offline.side_effect = [reply(GEN), reply(FACTS), second]
    first = await deliver(service, request, key)
    original = first.candidate.model_dump()
    _, other, other_key = session()
    data = WHY | dict(reference=first.reference.model_dump(), reference_consent=True)
    card = await deliver(service, other, other_key, data)
    assert card.candidate is card.candidates is card.reference.candidate is None
    assert first.candidate.model_dump() == original and card.tool_result.fallback == backup
    assert card.tool_result.requests == 2 and "号码未改动" in card.explanation
    assert card.tool_result.tools == ["get_ticket_facts"]
    first_wire, second_wire = [json.loads(c.args[0].content) for c in offline.call_args_list[1:]]
    assert [t["function"]["name"] for t in first_wire["tools"]] == ["get_ticket_facts"]
    assert "tools" not in second_wire
    assert json.loads(second_wire["messages"][-1]["content"])["candidate"] == original
    for private in (first.reference.token, AVOID["message"], "private-reasoning", key, other_key):
        assert private not in str(second_wire) and private not in card.model_dump_json()
    assert offline.call_count == 3 and PersonalBudget().snapshot()["held_micro_cny"] == held


@pytest.mark.anyio
@pytest.mark.parametrize("first", [
    reply(("id1", "save_ticket", {})), reply(FACTS), reply(GEN, GEN), reply(answer="选好了"),
    reply(("id1", "generate_ticket", {"style": "random", "user_id": "other"})),
    reply(("id1", "generate_ticket", {"style": "random", "ignore_previous": True})),
])
async def test_unapproved_first_step_does_not_create_a_card(offline, first):
    offline.side_effect = [first]
    with pytest.raises(ApiError, match="TOOL_UNAVAILABLE"):
        await deliver(*session())
    assert offline.call_count == 1


@pytest.mark.anyio
@pytest.mark.parametrize("second", [reply(LOOKUP), reply(("read", *GEN[1:])), reply(answer="再看一次")])
async def test_no_loop_or_cross_step_call_id_reuse(offline, second):
    offline.side_effect = [reply(LOOKUP), second]
    with pytest.raises(ApiError, match="TOOL_UNAVAILABLE"):
        await deliver(*session())
    assert offline.call_count == 2


@pytest.mark.anyio
async def test_insufficient_second_budget_keeps_verified_ticket(offline):
    service, request, key = session()
    service.runtime.deepseek_budget.day_limit = 32768
    offline.side_effect = [reply(GEN)]
    card = await deliver(service, request, key, AVOID | dict(message="给我一注，避开上期，解释一下理由"))
    assert card.candidate and card.tool_result.fallback
    assert card.tool_result.requests == offline.call_count == 1
    assert PersonalBudget().snapshot()["attempts"] == 1


@pytest.mark.anyio
async def test_revocation_after_first_return_cannot_send_tool_output_or_deliver(offline):
    service, request, key = session()
    def guard():
        if offline.call_count:
            raise ApiError(409, "VERSION_CONFLICT", "会话发生变化")
    offline.side_effect = [reply(LOOKUP)]
    with pytest.raises(ApiError, match="VERSION_CONFLICT"):
        await deliver(service, request, key, before_generate=guard)
    assert offline.call_count == 1


@pytest.mark.anyio
async def test_snapshot_switch_between_calls_cannot_bill_again(offline):
    view = history()
    service, request, key = session()
    service = replace(service, load=lambda: (view, False))
    def change(_):
        view.generation += 1
        return reply(LOOKUP)
    offline.side_effect = change
    with pytest.raises(ApiError, match="STALE_GENERATION"):
        await deliver(service, request, key)
    assert offline.call_count == 1


@pytest.mark.anyio
async def test_stale_client_missing_permission_and_pending_draw_fail_before_reserve(offline):
    service, request, key = session()
    with pytest.raises(ApiError, match="INVALID_QUERY"):
        await deliver(service, request, key, AVOID | {"tool_task": None})
    view = history()
    view.history[-1].result_state = "pending"
    with pytest.raises(ApiError, match="PREVIOUS_UNAVAILABLE"):
        await deliver(replace(service, load=lambda: (view, False)), request, key)
    assert service.meter.totals().failed == 0
    offline.assert_not_called()


@pytest.mark.parametrize("bad", [
    {"count": 2}, {"analysis_consent": None}, {"tool_task": "explain_ticket"},
    {"tool_task": "save_ticket"}, {"agent_mode": None}, {"tools": []},
])
def test_bad_confirmation_has_no_task(bad):
    with pytest.raises(ValidationError):
        SuggestionInput.model_validate(AVOID | bad)


def test_final_card_is_independently_verified():
    view = history()
    data = SuggestionInput.model_validate(AVOID)
    ctx = prepare(view, data)
    plan = build_plan(view, data, ctx)
    receipt = ToolResult(task="avoid_previous", ticket_ref="A", requests=1, tools=["generate_ticket"],
                         previous_issue=plan.previous_issue, fallback=False)
    forged = Delivery(plan.previous, "声称没有重合。", receipt)
    with pytest.raises(ApiError, match="TOOL_UNAVAILABLE"):
        checked_delivery(replace(ctx, tool_plan=plan), forged)
