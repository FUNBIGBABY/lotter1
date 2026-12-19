"""Local decomposition and optional AI17 receipts. Only synthetic, isolated requests."""

import json

import pytest

from app.intent_plan import PlanCheck, compile_plan
from app.plan_workflow import execution_steps, prepare, workflow
from tests.test_conversations import body, error
from tests.test_deepseek_trial import anyio_backend, offline
from tests.test_plan_http import INPUT, PLAN, PROPOSAL, reply, site

QUESTION = "给我两注，参考前20期，排除上一期，每注至少两颗红球出现过四次以上，蓝球尽量不同。"
ASK = INPUT | dict(message=QUESTION, include_workflow=True)
REFS = dict(status="ready", count=2, periods=20, rules=[], use=[1, 2, 3])
EMPTY = dict(status="clarify", count=None, periods=None, rules=[])
STEPS = ["sample", "previous", "frequency", "solve", "verify"]


def test_references_are_1_based_and_expand_before_ordinary_grounding():
    plan, need = prepare(QUESTION)
    assert not need and plan.count == 2 and plan.periods == 20 and plan.remaining == (1, 2)
    assert [(r["kind"], r["values"], r["sources"], r["soft"]) for r in plan.known] == [
        ("avoid_previous", [], [3], False), ("frequency", [2, 4], [4], False),
        ("distinct_blue", [], [5], True)]
    result = compile_plan(REFS, QUESTION, PlanCheck(), planning=plan)
    assert result and execution_steps(result.spec, result.periods) == STEPS
    assert result.evidence == ["排除上一期", "每注至少两颗红球出现过四次以上", "蓝球尽量不同"]
    assert result == compile_plan(REFS | dict(use=[1], rules=list(plan.known[1:])), QUESTION,
                                  PlanCheck(), planning=plan)
    assert result == compile_plan(dict(status="ready", count=2, periods=20, rules=list(plan.known)),
                                  QUESTION, PlanCheck())
    assert compile_plan(REFS, QUESTION, PlanCheck()) is None


@pytest.mark.parametrize(("question", "kinds", "steps"), [
    ("两注，蓝球不同", ["distinct_blue"], []),
    ("两注，参考十五期，蓝球不同", ["distinct_blue"], ["sample"]),
    ("两注，排除前一期", ["avoid_previous"], ["previous"]),
    ("两注，每注至少一个红球至少开出过2次", ["frequency"], ["sample", "frequency"]),
    ("三注，任意两注最多重复两个红球，蓝球不同", ["overlap", "distinct_blue"], []),
])
def test_only_required_dependencies_are_used(question, kinds, steps):
    plan, need = prepare(question)
    assert not need and [r["kind"] for r in plan.known] == kinds
    raw = REFS | dict(count=plan.count, periods=plan.periods, use=list(range(1, len(kinds) + 1)))
    result = compile_plan(raw, question, PlanCheck(), planning=plan)
    receipt = workflow(result.spec, result.periods, result.status, None, None)
    assert receipt.steps == steps + ["solve", "verify"] and receipt.need is None


@pytest.mark.parametrize("changes", [
    dict(use=[True, 2, 3]), dict(use=[1, "2", 3]), dict(use=[0]), dict(use=[4]), dict(use=[1, 1, 2, 3]),
    dict(use=[1, 3]), dict(use=[1, 2]), dict(use=[]), dict(periods=2), dict(count=1),
    dict(need="count"), dict(workflow=dict(steps=STEPS)), dict(tools=["solve"]), dict(answer="untrusted"),
])
def test_references_cannot_hide_omissions_or_create_authority(changes):
    plan, _ = prepare(QUESTION)
    assert compile_plan(REFS | changes, QUESTION, PlanCheck(), planning=plan) is None


def test_reference_expansion_counts_every_target_toward_the_limit():
    question = "五注，红球保留07"
    plan, _ = prepare(question)
    extra = plan.known[0] | dict(targets=[1, 2, 3, 4, 5])
    check = PlanCheck()
    proposal = REFS | dict(count=5, periods=None, use=[1], rules=[extra] * 8)
    assert compile_plan(proposal, question, check, planning=plan) is None
    assert check.difference == "shape"


@pytest.mark.parametrize(("message", "need"), [
    ("两注，哪注要蓝球11还没想好", "subject"),
    ("三注，第四注留红05", "count"), ("六注，蓝球不同", "count"),
    ("两注，参考最近101期", "periods"), ("一注，参考近八期和近十期", "periods"),
    ("一注，取近3期，每注至少一个红球出现至少四次", "periods"),
    ("两注，蓝球固定02，蓝球必须不同", "conflict"),
    ("三注，跨度依次递减", "relation"), ("两注，第一注和值要小于第二注", "relation"),
    ("两注，保留11", "ball"),
])
def test_known_information_gaps_have_no_execution_steps(message, need):
    _, issue = prepare(message)
    assert issue == need
    assert workflow(None, None, "clarify", issue, None).model_dump() == {"steps": [], "need": need}


def test_only_a_unique_adjacent_clause_can_supply_numbers_or_colour():
    plan, _ = prepare("四张，前两张蓝号尽量固定02，最后两张固定15。")
    a, b = plan.known
    assert a["soft"] and a["targets"] == [1, 2]
    assert not b["soft"] and b["targets"] == [3, 4] and b["sources"] == [2, 3]
    assert b["kind"] == "keep_blue" and b["values"] == [15]
    plan, _ = prepare("一注，排除蓝号05和09，红的这两个号都要。")
    assert [(r["kind"], r["values"]) for r in plan.known] == [("avoid_blue", [5, 9]), ("keep_red", [5, 9])]
    for fragment in ["。红的这两个号都要", "，红的这三个号都要", "，别太规整，红的这两个号都要"]:
        plan, _ = prepare("一注，排除蓝号05和09" + fragment)
        assert len(plan.known) == 1 and plan.remaining[-1] >= 3


def test_partial_clause_stays_open_even_if_cited():
    plan, _ = prepare("一注，保留红球09并且蓝球看手气。")
    assert plan.known[0]["sources"] == [2] and 2 in plan.remaining


@pytest.mark.parametrize(("text", "issue"), [
    ("来两张，所需出现次数待定。", "conditions"),
    ("要一注，期数还没定。", "periods"),
    ("挑三份，蓝球的号码稍后告诉你。", "ball"),
    ("配两组，等我补充号码再确定红球。", "ball"),
    ("给我两注，各注的跨度合计是30。", "relation"),
    ("新配三注，第二注红号和值减去第一注的和值必须为10。", "relation"),
    ("来两组，第一组蓝球是10，同时第一组蓝球不是10。", "conflict"),
    ("先来一张，再来两张，共四张。", "count"),
])
def test_report_the_missing_item_or_unsupported_dependency(text, issue):
    assert prepare(text)[1] == issue


@pytest.mark.parametrize("soft", [True, False])
def test_overlap_strength_cannot_change_when_combined_with_per_ticket_requirements(soft):
    text = "三组，第一组蓝球保留03，这三组的红球" + ("最好" if soft else "必须") + "完全不重。"
    plan, _ = prepare(text)
    keep, overlap = plan.known
    assert overlap == dict(kind="overlap", targets=[0], values=[0], soft=soft, sources=[3])
    proposal = dict(status="ready", count=3, periods=None, use=[1, 2], rules=[])
    assert compile_plan(proposal, text, PlanCheck(), planning=plan)
    bad = proposal | dict(use=[1], rules=[overlap | dict(soft=not soft)])
    check = PlanCheck()
    assert compile_plan(bad, text, check, planning=plan) is None
    assert check.difference == "strength"


def test_staged_counts_give_local_targets_but_never_ball_values():
    text = "先选两张，红球要16。然后配一张，红球别要16。一共三张。"
    plan, _ = prepare(text)
    assert plan.count == 3
    assert [(r["targets"], r["sources"]) for r in plan.known] == [([1, 2], [1, 2]), ([3], [3, 4])]
    proposal = REFS | dict(count=3, periods=None, use=[1, 2])
    result = compile_plan(proposal, text, PlanCheck(), planning=plan)
    assert result.evidence == ["先选两张，红球要16"] * 2 + ["然后配一张，红球别要16"]
    for bad in [dict(targets=[0]), dict(targets=[3]), dict(values=[2]), dict(sources=[3, 4])]:
        assert compile_plan(proposal | dict(use=[2], rules=[plan.known[0] | bad]), text,
                            PlanCheck(), planning=plan) is None


def test_complete_unordered_pool_needs_both_choices_and_distinctness():
    text = "帮我配两组，蓝球一组用08一组用14，随便哪组用哪个。"
    pool = dict(kind="keep_blue", values=[8, 14], targets=[0], sources=[2], soft=False)
    group = PROPOSAL["rules"][0]
    assert compile_plan(PROPOSAL | dict(rules=[pool, group]), text, PlanCheck())
    for wrong in [[pool], [group], [pool | dict(values=[8, 12, 14]), group],
                  [pool | dict(targets=[1], values=[8]), pool | dict(targets=[2], values=[14]), group]]:
        assert compile_plan(PROPOSAL | dict(rules=wrong), text, PlanCheck()) is None


def test_adjacent_reference_does_not_copy_the_verb_or_a_different_colour():
    text = "三注，第一注的红球固定13，最后两注这颗红球都不能要。"
    plan, _ = prepare(text)
    keep, avoid = plan.known
    assert keep["targets"] == [1] and avoid["targets"] == [2, 3] and avoid["kind"] == "avoid_red"
    assert compile_plan(REFS | dict(count=3, periods=None, use=[1, 2]), text, PlanCheck(), planning=plan)
    changed, _ = prepare(text.replace("这颗红球", "这颗蓝球"))
    assert len(changed.known) == 1
    dual, _ = prepare("一注，蓝色要么04要么14，红色两个都不能有。")
    assert [(r["kind"], r["values"]) for r in dual.known] == [("keep_blue", [4, 14]), ("avoid_red", [4, 14])]


@pytest.mark.parametrize("kind,values", [("avoid_previous", []), ("frequency", [1, 3])])
def test_unrelated_utterance_cannot_request_data_by_adding_a_rule(kind, values):
    question = "一注，号码要顺眼"
    extra = dict(kind=kind, values=values, soft=False, targets=[0], sources=[2])
    assert compile_plan(PROPOSAL | dict(count=1, rules=[extra]), question, PlanCheck()) is None


@pytest.mark.parametrize("changes", [dict(need="tell"), dict(need="count", count=2), dict(need="task", use=[1])])
def test_malformed_abstention_cannot_label_the_response(changes):
    plan, _ = prepare(QUESTION)
    check = PlanCheck()
    assert compile_plan(EMPTY | changes, QUESTION, check, planning=plan) is None
    assert check.need is None and not check.correctable


@pytest.mark.anyio
async def test_workflow_has_no_implicit_correction_or_data_access(site, offline):
    offline.side_effect = [reply(REFS)]
    answer = body(await site.http.post(PLAN, json=ASK))
    assert answer["workflow"] == dict(steps=STEPS, need=None)
    assert "requests" not in answer and "repair_reason" not in answer
    wire = json.loads(offline.call_args.args[0].content)
    user = json.loads(wire["messages"][1]["content"])
    assert "tools" not in wire and set(user) == {"clauses", "planning"}
    assert "".join(user["clauses"].values()) == QUESTION
    assert user["planning"] == json.loads(json.dumps(prepare(QUESTION)[0].payload()))
    error(await site.http.post(PLAN, json=ASK), 409, "REQUEST_COMPLETED")
    assert offline.call_count == 1


@pytest.mark.anyio
@pytest.mark.parametrize("extra", [dict(include_workflow=1), dict(include_workflow="true"),
                                    dict(workflow={}), dict(use=[1]), dict(need="count")])
async def test_client_cannot_supply_steps_or_relax_consent(site, offline, extra):
    error(await site.http.post(PLAN, json=ASK | extra), 422, "INVALID_QUERY")
    offline.assert_not_called()


@pytest.mark.anyio
@pytest.mark.parametrize("success", [False, True])
async def test_correction_is_bounded_and_only_references_original_requirements(site, offline, success):
    bad = REFS | dict(use=[4])
    offline.side_effect = [reply(bad), reply(REFS if success else bad)]
    answer = body(await site.http.post(PLAN, json=ASK | dict(repair_consent=True)))
    assert answer["status"] == ("ready" if success else "clarify")
    assert answer["requests"] == offline.call_count == 2 and answer["repair_reason"] == "evidence"
    assert answer["workflow"]["steps"] == (STEPS if success else [])
    first, second = [json.loads(json.loads(c.args[0].content)["messages"][1]["content"])
                     for c in offline.call_args_list]
    assert second.pop("feedback")["reason"] == "evidence" and second == first


@pytest.mark.anyio
@pytest.mark.parametrize(("message", "proposal", "need"), [
    ("两注，避开08。", PROPOSAL | dict(rules=[dict(kind="avoid_red", values=[8], targets=[0],
                                               sources=[2], soft=False)]), "ball"),
    ("两注，第三注留红球11。", EMPTY, "count"),
    ("两注，蓝球按那个来。", EMPTY | dict(need="ball"), "ball"),
    ("两注，蓝球按那个来。", EMPTY | dict(status="unsupported"), "unsupported"),
])
async def test_clarification_does_not_trigger_another_call(site, offline, message, proposal, need):
    offline.side_effect = [reply(proposal)]
    response = body(await site.http.post(PLAN, json=ASK | dict(message=message, repair_consent=True)))
    assert response["workflow"] == dict(steps=[], need=need)
    assert response["spec"] is None and offline.call_count == 1


@pytest.mark.anyio
async def test_quick_mode_preserves_the_whole_message_before_optional_hints(site, offline):
    offline.side_effect = [reply(PROPOSAL)]
    answer = body(await site.http.post(PLAN, json=INPUT | dict(agent_mode="quick", include_workflow=True)))
    assert answer["workflow"] == dict(steps=["solve", "verify"], need=None)
    wire = json.loads(offline.call_args.args[0].content)
    user = json.loads(wire["messages"][1]["content"])
    assert set(user) == {"clauses"} and "".join(user["clauses"].values()) == INPUT["message"]
    assert offline.call_count == 1
