"""AI05 tool permissions and lottery rules. Fixed draws, no transport or storage."""

import json
from dataclasses import replace

import pytest

from app.agent_tools import (ToolPlan, build_plan, execute_tool, local_reason, required_task, tools_for,
                             verify_ticket)
from app.assistant_models import Candidate, SuggestionInput, checked_candidate, prepare
from app.assistant_text import validate_answer
from app.service import ApiError
from tests.test_assistant_analysis import ADVANCED, history
from tests.test_assistant_questions import PICK


def request_for(task="avoid_previous", message="给我一注，避开上期。", **options):
    body = ADVANCED | dict(agent_mode="smart", tool_task=task, message=message) | options
    if task == "explain_ticket":
        ref = {k: body[k] for k in ("issue", "generation", "from_issue", "to_issue")}
        body.update(reference_consent=True,
                    reference=dict(ref, answer="历史答复摘录", candidate=PICK, token="a" * 64))
    return SuggestionInput.model_validate(body)


def plan_for(*args, **options):
    view, data = history(), request_for(*args, **options)
    ctx = replace(prepare(view, data), task_id="offline-seed")
    return build_plan(view, data, ctx), ctx


def draft(reds=(), blue=None, remove=(), blues=()):
    locked = {"reds": list(reds), "blue": blue}
    return dict(pick=locked, locked=locked, excluded=dict(reds=list(remove), blues=list(blues)))


@pytest.mark.parametrize("text", [
    "帮我选一注，避开上期", "参考近20期，避开上一期中奖球，给我一注", "上期的号码都不要",
    "选一注，不要与上期有重号", "不要选跟上一期一样的球", "排除上次开奖的号码", "避开上期所有号码",
    "上期的号码一个也不要", "与上期完全不同", "不要有上期的号码", "帮我选１注，避免和上期重号",
    "Generate a ticket and exclude the previous draw", "avoid last draw",
])
def test_dynamic_exclusion_is_required_even_without_a_quoted_pick(text):
    assert required_task(text, False) == "avoid_previous"


@pytest.mark.parametrize("text", [
    "为什么这么选？", "解释一下这注，别换号", "为什么选了红球01？", "这注为什么这么搭配", "刚才那注怎么选的",
    "为什么选了 01", "说说上一注的理由", "只解释不换号", "为什么选了刚才这组号码？", "为什么？",
    "Why did you choose 01?", "Explain that pick", "再详细解释一下", "为什么这么选？别给我换一注。",
    "为什么选了这注，为什么要避开上期？",
])
def test_explanation_is_read_only(text):
    assert required_task(text, True) == "explain_ticket"


@pytest.mark.parametrize("text", [
    "给我一注，不用避开上期", "给我一注，别避开上期", "不用刻意排除上期", "参考上期，挑一注并说明理由",
    "为什么这么选，帮我换一注", "把刚才的蓝球换成07，其他号码不变", "红球别动，蓝球改为09",
    "给我一注，解释为什么这么选。", "按这个思路帮我生成一期", "近10期连号出现几次？",
    "请根据最近20期中奖球预测最有可能的一注球", "请分析最近十期的和值、跨度和重号，给我一注参考。",
])
def test_do_not_misclassify_negations_edits_or_existing_requests(text):
    assert required_task(text, True) is None


@pytest.mark.parametrize("change", [
    {"result_state": "pending"}, {"result_state": "review"}, {"blue": None}, {"reds": []},
    {"code": "2026100"},
])
def test_previous_cannot_be_replaced_by_an_older_verified_draw(change):
    data = request_for(to_issue="2026140")
    view = history()
    view.history[-1] = view.history[-1].model_copy(update=change)
    with pytest.raises(ApiError, match="PREVIOUS_UNAVAILABLE"):
        build_plan(view, data, prepare(view, data))


def test_previous_is_bound_to_target_and_not_the_statistics_window():
    data = request_for(to_issue="2026140")
    view = history()
    ctx = prepare(view, data)
    plan = build_plan(view, data, ctx)
    previous = execute_tool(plan, ctx, "get_previous_draw", {})
    assert ctx.sample_size == 9 and previous == {
        "previous_issue": "2026141", "reds": [10, 15, 20, 28, 32, 33], "blue": 1,
    }
    previous["reds"].clear()
    assert plan.previous.reds == view.history[-1].reds == [10, 15, 20, 28, 32, 33]
    view.current.gap_before = True
    with pytest.raises(ApiError, match="PREVIOUS_UNAVAILABLE"):
        build_plan(view, data, ctx)
    view.current.gap_before = False
    view.current.previous_code = None
    with pytest.raises(ApiError, match="PREVIOUS_UNAVAILABLE"):
        build_plan(view, data, ctx)
    view.generation += 1
    with pytest.raises(ApiError, match="STALE_GENERATION"):
        build_plan(view, data, ctx)


@pytest.mark.parametrize("rules", [
    draft(reds=[15]), draft(blue=1), draft(remove=range(1, 28)), draft(blues=range(2, 17)),
])
def test_conflicts_stop_before_model_reservation(rules):
    with pytest.raises(ApiError, match="TOOL_CONFLICT"):
        plan_for(draft=rules)


@pytest.mark.parametrize("message", ["避开上期的红球和蓝球", "上期蓝球、红球都不要", "红蓝球都避开上期"])
def test_both_colours_are_not_a_partial_exclusion(message):
    plan, _ = plan_for(message=message)
    assert plan.previous_issue == "2026141"


@pytest.mark.parametrize("style", ["balanced", "frequent", "rare", "random"])
def test_colour_specific_exclusion_and_independent_recheck(style):
    # Last blue is 01, last reds include 10. Both are valid across colours.
    plan, ctx = plan_for(draft=draft(reds=[1, 3], blue=10, remove=[4, 5]))
    result = execute_tool(plan, ctx, "generate_ticket", {"style": style})
    pick = Candidate.model_validate(result["candidate"])
    assert not set(pick.reds).intersection(plan.previous.reds + [4, 5])
    assert {1, 3}.issubset(pick.reds) and pick.blue == 10
    assert result["ticket_ref"] == "A" and result["checks"]["same_color_overlap"] == 0
    assert result["previous_issue"] == "2026141" and result["facts"]["sum"] == sum(pick.reds)
    reason = local_reason(plan, ctx, pick)
    assert plan.previous_issue in reason
    assert checked_candidate(ctx, dict(answer=reason, candidate=result["candidate"],
                                       statistics=ctx.frequencies().model_dump())) == pick
    for reds, blue in [([1, 3, 7, 8, 12, 15], 10), (pick.reds, 1), (pick.reds, 6),
                       ([1, 2, 3, 5, 6, 8], 10), ([1, 2, 6, 7, 8, 9], 10)]:
        with pytest.raises(ValueError):
            verify_ticket(plan, ctx, Candidate(reds=reds, blue=blue))


def test_shapes_are_checked_even_if_the_request_also_mentions_a_draw():
    plan, ctx = plan_for(message="给我一注，避开上期且三奇三偶，蓝球取偶数", draft=draft())
    result = execute_tool(plan, ctx, "generate_ticket", {"style": "balanced"})
    assert result["facts"]["odd_even"] == [3, 3]
    assert result["candidate"]["blue"] % 2 == 0
    with pytest.raises(ValueError):
        verify_ticket(plan, ctx, Candidate(reds=[1, 3, 5, 7, 9, 11], blue=4))
    plan, ctx = plan_for(message="避开上期，红球和值必须为1")
    with pytest.raises(ValueError):
        execute_tool(plan, ctx, "generate_ticket", {"style": "random"})


def test_local_generation_cannot_expand_privileges_or_relax_rules():
    plan, ctx = plan_for("generate_ticket", "帮我随机生成一注",
                         draft=draft(reds=[1, 2, 3, 4, 5], remove=range(7, 34), blues=range(1, 16)))
    result = execute_tool(plan, ctx, "generate_ticket", {"style": "random"})
    assert result["candidate"] == dict(reds=[1, 2, 3, 4, 5, 6], blue=16)
    assert "previous_issue" not in result and plan.previous is None
    assert [t["function"]["name"] for t in tools_for(plan)] == ["generate_ticket"]
    for name, args in [("get_previous_draw", {}), ("get_ticket_facts", {"ticket_ref": "A"})]:
        with pytest.raises(ValueError):
            execute_tool(plan, ctx, name, args)


def test_explanation_rechecks_original_only_and_never_shares_authorization():
    plan, ctx = plan_for("explain_ticket", "为什么选了红球 01？")
    original = Candidate.model_validate(PICK)
    names = [t["function"]["name"] for t in tools_for(plan)]
    assert names == ["get_ticket_facts"]
    facts = execute_tool(plan, ctx, names[0], {"ticket_ref": "A"})
    assert facts["candidate"] == PICK and facts["checks"] == {"unchanged": True}
    assert facts["facts"]["red_hits"]["01"] == ctx.red_counts[0]
    raw = json.dumps(facts, ensure_ascii=False)
    assert all(secret not in raw for secret in ["历史答复摘录", ctx.question, "offline-seed", "a" * 64])
    explanation = local_reason(plan, ctx, original)
    assert "号码未改动" in explanation and f"红球 01 开出 {ctx.red_counts[0]} 次" in explanation
    validate_answer(explanation, ctx.frequencies(), ctx.question, agent=True)
    assert checked_candidate(ctx, dict(answer=explanation, candidate=None,
                                       statistics=ctx.frequencies().model_dump())) is None
    assert "没有蓝球 01" in local_reason(plan, replace(ctx, question="为什么选蓝球01"), original)
    with pytest.raises(ValueError):
        verify_ticket(plan, ctx, Candidate(reds=[2, 3, 4, 5, 6, 31], blue=7))
    for name, args in [("generate_ticket", {"style": "random"}), ("get_previous_draw", {}),
                       ("get_ticket_facts", {"ticket_ref": "B"}), ("get_ticket_facts", {})]:
        with pytest.raises(ValueError):
            execute_tool(plan, ctx, name, args)
    assert ctx.previous.candidate == original


@pytest.mark.parametrize("name,args", [
    ("save_pick", {}), ("get_previous_draw", {"issue": "2026140"}), ("get_previous_draw", None),
    ("get_previous_draw", {"token": "fake"}), ("generate_ticket", {"style": "balanced", "count": 5}),
    ("generate_ticket", {"style": "balanced", "user": "other"}), ("generate_ticket", {"style": "off"}),
    ("generate_ticket", {"style": True}), ("generate_ticket", {"style": ["random"]}), ("generate_ticket", {}),
])
def test_exact_tool_schema_and_scope(name, args):
    plan, ctx = plan_for()
    declared = tools_for(plan)
    assert [t["function"]["name"] for t in declared] == ["get_previous_draw", "generate_ticket"]
    assert all(t["function"]["parameters"]["additionalProperties"] is False for t in declared)
    declared[-1]["function"]["parameters"]["properties"]["style"]["enum"].append("off")
    with pytest.raises(ValueError):
        execute_tool(plan, ctx, name, args)


def test_mismatched_task_or_missing_authorization_is_rejected_before_reservation():
    view = history()
    data = request_for()
    ctx = prepare(view, data)
    for override in [dict(tool_task="generate_ticket"), dict(analysis_consent=None),
                     dict(tool_task=None), dict(question_consent=None), dict(agent_mode=None)]:
        with pytest.raises(ApiError, match="INVALID_QUERY"):
            build_plan(view, data.model_copy(update=override), ctx)
    for message in ["给我一注", "只排除上期蓝球", "为什么这么选？", "别避开上期"]:
        with pytest.raises(ApiError, match="INVALID_QUERY"):
            plan_for(message=message)
    with pytest.raises(ValueError):
        execute_tool(ToolPlan("avoid_previous"), ctx, "get_previous_draw", {})
