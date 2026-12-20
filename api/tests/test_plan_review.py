"""AI18 source-based review, verification and abstention with an offline transport."""

import json
from unittest.mock import patch

import pytest

from app.intent_plan import PlanCheck, checked_plan, compile_plan
from app.plan_facts import source_facts
from app.plan_workflow import Reading, prepare
from tests.test_conversations import body, error
from tests.test_deepseek_trial import anyio_backend, offline
from tests.test_plan_http import INPUT, PLAN, PROPOSAL, patch_replies, reply, site

ASK = INPUT | dict(include_workflow=True, include_review=True)
BLUES = dict(status="ready", count=2, periods=None, use=[1], rules=[])
EMPTY = dict(status="clarify", count=None, periods=None, rules=[])


@pytest.mark.parametrize("count", [0, 6, True, 1.5])
def test_ticket_scope_cache_is_bounded(count):
    with pytest.raises(ValueError):
        Reading("三张，末张蓝号固定07。").facts(count)


def test_relative_subjects_are_never_reused_across_counts_or_questions():
    reading = Reading("末张蓝球固定07")
    assert reading.review(3).facts[0].rule.target == 3
    assert reading.review(5).facts[0].rule.target == 5
    assert reading.facts(3) is reading.facts(3)
    assert reading.question not in repr(reading)
    with pytest.raises(ValueError):
        prepare("另一道问题", reading)
    check = PlanCheck(reading=reading)
    assert compile_plan(PROPOSAL, INPUT["message"], check) is None
    assert not check.correctable


@pytest.mark.parametrize("question", [
    "帮我选三注，蓝色先安排，第一注定为04，后两注定为10。再管红的，三注都不要这两个号。",
    "三组，先说蓝球，头两组选择05，末组固定11。再说红球，一律排除这两个号。",
])
def test_scope_and_colour_are_separate_and_references_keep_their_source(question):
    reading = Reading(question)
    planning, need = prepare(question, reading)
    assert not need
    first, last, both = planning.known
    assert first["kind"] == last["kind"] == "keep_blue"
    assert sorted(first["targets"] + last["targets"]) == [1, 2, 3]
    assert both["kind"] == "avoid_red" and both["targets"] == [0]
    assert both["values"] == first["values"] + last["values"]
    assert both["sources"] == [3, 6]
    result = compile_plan(BLUES | dict(count=3, use=[1, 2, 3]), question, PlanCheck(reading=reading), planning=planning)
    assert result and len(result.spec.rules) == 4
    assert len(reading.review(3).facts) == 4
    assert all(str(n).zfill(2) in result.evidence[-1] for n in both["values"])


@pytest.mark.parametrize("text", [
    "两注，第一注红球保留08和12，第二注排除蓝球05。红球排除之前提到的三个。",
    "三注，第一注红球08，第二注红球09，第三注红球排除之前提到的一个。",
    "两注，第一注蓝球固定06。第二注红球排除之前提到的一个。",
    "三张，先说红球。第一张固定01，第二张固定05。",
])
def test_unclear_references_cannot_certify_an_invented_requirement(text):
    planning, _ = prepare(text)
    assert all(r["kind"] != "avoid_red" for r in planning.known)
    if "先说" in text:
        assert not planning.known


@pytest.mark.parametrize("cue", ["刚才", "刚刚", "之前", "前面"])
def test_an_explicit_reference_keeps_its_own_verb_and_new_batch_targets(cue):
    text = f"先选一注，红球尽量保留12和24，蓝球排除04。然后来两注，红球不要{cue}说的这两个。共三注。"
    planning, _ = prepare(text)
    first, other, last = planning.known
    assert first["soft"] and other["kind"] == "avoid_blue"
    assert last == dict(kind="avoid_red", values=[12, 24], soft=False, targets=[2, 3], sources=[2, 4, 5])
    result = compile_plan(BLUES | dict(count=3, use=[1, 2, 3]), text, PlanCheck(reading=Reading(text)), planning=planning)
    assert result.status == "ready" and result.spec.count == 3
    assert [(r.target, r.kind, r.values, r.soft) for r in result.spec.rules] == [
        (1, "keep_red", [12, 24], True), (1, "avoid_blue", [4], False),
        (2, "avoid_red", [12, 24], False), (3, "avoid_red", [12, 24], False),
    ]
    assert all("12和24" in quote and cue in quote for quote in result.evidence[-2:])


@pytest.mark.anyio
async def test_current_question_can_supply_a_reference_but_never_history(site, offline):
    first = "第一注蓝球固定06"
    text = f"来两注，{first}。第二注排除刚刚说的那颗蓝球。"
    offline.side_effect = [reply(BLUES | dict(use="all"))]
    answer = body(await site.http.post(PLAN, json=ASK | dict(message=text, repair_consent=True)))
    assert answer["requests"] == offline.call_count == 1 and answer["status"] == "ready"
    assert answer["spec"]["rules"][-1] == dict(target=2, kind="avoid_blue", values=[6], soft=False)
    assert first in answer["evidence"][-1] and "刚刚" in answer["evidence"][-1]
    assert answer["review"]["complete"]
    assert compile_plan(BLUES | dict(use=[1, 2]), text, PlanCheck(), planning=prepare(text)[0]) is None


@pytest.mark.parametrize("text", [
    "来两注，第一注排除刚才说的这个红球，第二注红球固定12。",
    "来两注，第一注红球固定12，第二注蓝球排除刚才提到的一个。",
    "来两注，第一注红球固定12，第二注红球排除之前提到的两个。",
    "来三注，第一注红球固定12，第二注红球固定15，第三注红球排除刚才说的一个。",
    "来三注，第一注红球固定12，第二注我想试试红球15，第三注红球排除刚才说的一个。",
    "来两注，第一注红球固定12，第二注排除刚才说的这颗红球。蓝球沿用刚才的。",
    "来两注，第一注红球固定12，第二注排除刚才说的这颗红球。蓝球照搬原方案。",
])
def test_every_reference_needs_its_own_unique_local_antecedent(text):
    reading = Reading(text)
    planning, need = prepare(text, reading)
    check = PlanCheck(reading=reading, need=need)
    result = compile_plan(BLUES | dict(count=planning.count, use="all"), text, check, planning=planning)
    assert result.status == "unsupported" and result.spec is None
    assert check.need == "task" and not check.correctable


@pytest.mark.parametrize(("shape", "kind", "n"), [
    ("红球只放两个单数", "odd", 2), ("红号只选4个偶数", "odd", 2),
    ("红球的大号得有四个", "small", 2), ("红色小号有五颗", "small", 5),
])
def test_equivalent_partitions_have_the_same_review(shape, kind, n):
    question = "两张，每张" + shape + "。"
    review = Reading(question).review(2)
    assert review.complete
    assert review.facts[0].rule.model_dump() == dict(kind=kind, values=[n], target=0, soft=False)


def test_review_quotes_and_fact_counts_are_bounded():
    long = Reading("两注，蓝球" + " " * 180 + "不同")
    assert long.review(2).model_dump() == dict(facts=[], complete=False)
    many = Reading("两注，" + "蓝球不同，" * 41)
    assert len(many.review(2).facts) == 40 and not many.review(2).complete


@pytest.mark.anyio
@pytest.mark.parametrize("extra", [
    dict(include_review=1), dict(include_review="true"), dict(include_review=None),
    dict(include_workflow=False), dict(review=None), dict(facts=[]), dict(complete=True),
])
async def test_only_a_strict_opt_in_can_request_review(site, offline, extra):
    error(await site.http.post(PLAN, json=ASK | extra), 422, "INVALID_QUERY")
    offline.assert_not_called()


@pytest.mark.anyio
async def test_same_requirements_from_input_through_repair_to_review(site, offline):
    question = "做两注，蓝球不同，第一注尽量保留红球06。"
    request = ASK | dict(message=question, repair_consent=True)
    offline.side_effect = patch_replies(BLUES, dict(id=2, op="add", use=2))
    with patch("app.plan_workflow.source_facts", wraps=source_facts) as parse:
        response = body(await site.http.post(PLAN, json=request))
        parse.assert_called_once_with(question, 2)
    assert response["requests"] == offline.call_count == 2 and response["status"] == "ready"
    assert response["review"] == dict(complete=True, facts=[
        dict(quote="蓝球不同", rule=dict(target=0, kind="distinct_blue", values=[], soft=False)),
        dict(quote="第一注尽量保留红球06", rule=dict(target=1, kind="keep_red", values=[6], soft=True))])
    assert [r["target"] for r in response["spec"]["rules"]] == [0, 1]
    a, b = [json.loads(call.args[0].content) for call in offline.call_args_list]
    assert "tools" not in a and "tools" not in b
    first, second = [json.loads(payload["messages"][1]["content"]) for payload in (a, b)]
    assert set(first) == {"clauses", "planning"}
    assert second.pop("feedback")["verified_rules"] == first["planning"]["known"]
    assert second == first
    assert question not in str(site.report.snapshot())
    error(await site.http.post(PLAN, json=request), 409, "REQUEST_COMPLETED")


@pytest.mark.anyio
async def test_correction_can_replace_misplaced_clause_numbers_with_all_verified_requirements(site, offline):
    request = ASK | dict(message="做两注，蓝球不同，第一注尽量保留红球06。", repair_consent=True)
    offline.side_effect = [reply(BLUES | dict(use=[2, 3])), reply(BLUES | dict(use="all"))]
    answer = body(await site.http.post(PLAN, json=request))
    assert answer["requests"] == offline.call_count == 2 and answer["repair_reason"] == "evidence"
    assert answer["status"] == "ready" and answer["review"]["complete"]
    assert answer["spec"]["rules"] == [fact["rule"] for fact in answer["review"]["facts"]]
    assert answer["evidence"] == ["蓝球不同", "第一注尽量保留红球06"]


@pytest.mark.anyio
async def test_unfamiliar_conditions_are_reviewable_but_are_not_local_facts(site, offline):
    question = "两注，蓝球不同，红色奇偶来个对半分。"
    extra = dict(kind="odd", values=[3], targets=[0], soft=False, sources=[3])
    offline.side_effect = [reply(BLUES | dict(rules=[extra]))]
    answer = body(await site.http.post(PLAN, json=ASK | dict(message=question)))
    assert len(answer["spec"]["rules"]) == 2
    assert answer["review"] == dict(complete=False, facts=[dict(
        quote="蓝球不同", rule=dict(kind="distinct_blue", target=0, values=[], soft=False))])


@pytest.mark.anyio
@pytest.mark.parametrize(("question", "need", "status"), [
    ("选两注，第三注蓝球固定06。", "count", "clarify"),
    ("新选两注，避开08。", "ball", "clarify"),
    ("两注，红球的出现次数还没定。", "conditions", "clarify"),
    ("来两注，两注的跨度必须不同。", "relation", "unsupported"),
    ("只想分析蓝球，蓝球不同。", "task", "unsupported"),
])
@pytest.mark.parametrize("candidate", [PROPOSAL, EMPTY])
async def test_local_gaps_override_provider_guesses_and_generic_labels(site, offline, question, need, status, candidate):
    offline.side_effect = [reply(candidate)]
    result = body(await site.http.post(PLAN, json=ASK | dict(message=question, repair_consent=True)))
    assert result["status"] == status and result["review"] is None and result["spec"] is None
    assert result["workflow"] == dict(steps=[], need=need)
    assert result["requests"] == offline.call_count == 1


@pytest.mark.anyio
@pytest.mark.parametrize("injected", [dict(review={}), dict(complete=True), dict(facts=[]), dict(tools=["solve"])])
async def test_the_provider_cannot_supply_local_review_or_trigger_an_extra_call(site, offline, injected):
    offline.side_effect = [reply(BLUES | injected)]
    result = body(await site.http.post(PLAN, json=ASK | dict(repair_consent=True)))
    assert result["review"] is None and result["status"] == "clarify"
    assert result["requests"] == offline.call_count == 1


@pytest.mark.anyio
async def test_legacy_review_opt_out_is_unchanged(site, offline):
    offline.side_effect = [reply(PROPOSAL)]
    response = body(await site.http.post(PLAN, json=ASK | dict(include_review=False)))
    assert "review" not in response and response["status"] == "ready"


@pytest.mark.parametrize("lead", [
    "每位来一张，总共三张", "我和伙伴各要一张，一共两张", "每个人拿一份，合计三份",
])
def test_per_person_shares_are_not_the_total_or_target(lead):
    text = lead + "。红球都得带22，第二张蓝球固定03。如果能让每张都没连号就更好。"
    reading = Reading(text)
    plan, need = prepare(text, reading)
    assert not need and plan.count == (2 if "两" in lead else 3)
    proposal = BLUES | dict(count=plan.count, use="all")
    result = compile_plan(proposal, text, PlanCheck(reading=reading), planning=plan)
    assert [(r.target, r.kind, r.soft) for r in result.spec.rules] == [
        (0, "keep_red", False), (2, "keep_blue", False), (0, "run", True)]


def test_inconsistent_totals_cannot_be_silently_reinterpreted():
    for question in ["每人三份，合计两份。", "各要一张，总计两张，共三张。"]:
        assert prepare(question)[1] == "count"


@pytest.mark.parametrize("operation", ["相减后取绝对值", "相差", "的距离", "之间的差值", "相加"])
def test_pair_arithmetic_cannot_be_downgraded_to_different_blues(operation):
    text = f"新选两注，任意两注的蓝球{operation}至少为4。"
    assert prepare(text)[1] == "relation"
    assert not checked_plan(dict(status="ready", periods=None, evidence=[text],
                                 spec=dict(count=2, rules=[dict(target=0, kind="distinct_blue",
                                                               values=[], soft=False)])), text)
    assert prepare("两注，蓝球不同，红球最大和最小相差15到25。")[1] is None


@pytest.mark.parametrize(("text", "hits"), [
    ("两组，每组红色先确保有三颗在过去36期各出现了至少五次。", [3, 5]),
    ("来两组，每注选近36期开出至少六次的两个红号。", [2, 6]),
])
def test_hit_thresholds_are_certified_in_both_orders(text, hits):
    plan, _ = prepare(text)
    assert plan.periods == 36
    assert plan.known[0]["kind"] == "frequency" and plan.known[0]["values"] == hits
    assert compile_plan(BLUES | dict(periods=36, use="all"), text, PlanCheck(reading=Reading(text)), planning=plan)


@pytest.mark.anyio
@pytest.mark.parametrize(("hits", "soft", "ready"), [(12, False, True), (13, False, False), (13, True, True)])
async def test_sample_limit_applies_even_if_only_model_understands_the_wording(site, offline, hits, soft, ready):
    text = f"来两组，看近12期，{'最好' if soft else '必须'}找个露脸{hits}次以上的红号。"
    assert not prepare(text)[0].known
    rule = dict(kind="frequency", targets=[0], values=[1, hits], soft=soft, sources=[3])
    offline.side_effect = [reply(PROPOSAL | dict(periods=12, rules=[rule]))]
    result = body(await site.http.post(PLAN, json=ASK | dict(message=text, repair_consent=True)))
    assert offline.call_count == 1
    if ready:
        assert result["status"] == "ready" and result["workflow"]["need"] is None
    else:
        assert result["status"] == "clarify" and result["review"] is None
        assert result["workflow"] == dict(steps=[], need="periods")


def test_bulk_reference_requires_a_bound_reading_and_cannot_conceal_a_conflict():
    text = "两注，保留红球06，两注蓝球不同。"
    reading = Reading(text)
    plan, _ = prepare(text, reading)
    proposal = BLUES | dict(use="all")
    assert compile_plan(proposal, text, PlanCheck(), planning=plan) is None
    assert compile_plan(proposal, text, PlanCheck(reading=reading), planning=plan).spec.count == 2
    wrong = dict(kind="avoid_red", targets=[0], values=[6], sources=[2], soft=False)
    for data in [dict(count=3), dict(use="ALL"), dict(use=True), dict(rules=[wrong]), dict(actions=[])]:
        assert compile_plan(proposal | data, text, PlanCheck(reading=reading), planning=plan) is None


def test_review_only_removes_fully_validated_redundant_hard_requirements():
    text = "三张，每张排除红球07和18。"
    reading = Reading(text)
    plan, _ = prepare(text, reading)
    extra = dict(kind="avoid_red", targets=[1, 2, 3], values=[7], sources=[2], soft=False)
    candidate = BLUES | dict(count=3, use="all", rules=[extra])
    result = compile_plan(candidate, text, PlanCheck(reading=reading), planning=plan)
    assert len(result.spec.rules) == 1 and result.evidence == ["每张排除红球07和18"]
    for changes in [dict(sources=[1]), dict(values=[7, 11]), dict(soft=True), dict(targets=[1, 4])]:
        assert compile_plan(candidate | dict(rules=[extra | changes]), text,
                            PlanCheck(reading=reading), planning=plan) is None
