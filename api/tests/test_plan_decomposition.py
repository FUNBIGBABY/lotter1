"""AI20. Expectations are fixed independently of planning and solver output."""

import json

import pytest

from app.agent_modes import MODES
from app.intent_plan import PlanCheck, checked_plan, compile_plan
from app.plan_repair import feedback
from app.plan_workflow import Reading, prepare
from tests.test_conversations import body
from tests.test_deepseek_trial import anyio_backend, offline
from tests.test_plan_http import INPUT, PLAN, patch_replies, reply, site


def row(kind, values, source, targets=(0,), soft=False):
    return dict(kind=kind, values=values, sources=[source], targets=list(targets), soft=soft)


def candidate(*rules, count=2, use="all"):
    return dict(status="ready", count=count, periods=None, use=use, rules=list(rules))


def review(question, first, second=None):
    reading = Reading(question)
    planning, need = prepare(question, reading)
    assert planning and not need
    check = PlanCheck(reading=reading, requests=1, include_gaps=True)
    result = compile_plan(first, question, check, retain_sources=True, planning=planning)
    if second is not None:
        assert result is None and feedback(question, check)
        check.requests = 2
        result = compile_plan(second, question, check, retain_sources=True, planning=planning)
    if result:
        assert checked_plan(result, question, check)
    return result, check


GROUPS = "来三注，前两注红号务必帮我留住09，最后一注红号排除09。蓝球不同。"
PAIR = row("keep_red", [9], 2, (1, 2))
MIXED = "两注，蓝球不同，红球请把和值收在88到111之间，每注红色奇偶给我对半，今天周末。"
TOTAL = row("sum", [88, 111], 3)
PARITY = row("odd", [3], 4)


@pytest.mark.parametrize(("who", "targets"), [("前两注", [1, 2]), ("第一注", [1]), ("第二注", [2])])
@pytest.mark.parametrize(("verb", "kind"), [("留住", "keep_red"), ("排除", "avoid_red")])
@pytest.mark.parametrize("number", [9, 17])
def test_changing_one_component_does_not_change_other_obligations(who, targets, verb, kind, number):
    text = f"来三注，{who}红号务必帮我{verb}{number:02}，最后一注红号排除09。蓝球不同。"
    item = row(kind, [number], 2, targets)
    plan, check = review(text, candidate(item, count=3))
    assert plan and not check.reading.review(3).complete
    assert [(r.kind, r.values, r.target) for r in plan.spec.rules] == [
        ("avoid_red", [9], 3), ("distinct_blue", [], 0), *((kind, [number], t) for t in targets)]
    for changes in [dict(targets=[targets[0]] if len(targets) == 2 else [1, 2]),
                    dict(kind="avoid_red" if kind == "keep_red" else "keep_red"), dict(soft=True)]:
        bad = candidate(item | changes, count=3)
        assert review(text, bad)[0] is None
        assert review(text, candidate(count=3), bad)[0] is None


@pytest.mark.parametrize("bad", [
    [TOTAL | dict(values=[88, 112]), PARITY],
    [TOTAL | dict(soft=True), PARITY],
    [TOTAL, PARITY | dict(targets=[1])],
    [TOTAL, PARITY | dict(values=[4])],
    [TOTAL, PARITY, row("small", [3], 5)],
    [TOTAL, PARITY, row("run", [1], 4) | dict(sources=[3, 4, 5])],
    [TOTAL, PARITY, row("sum", [90, 105], 3)],
])
def test_same_citations_do_not_protect_changed_or_added_conditions(bad):
    assert review(MIXED, candidate(*bad))[0] is None
    assert review(MIXED, candidate(TOTAL), candidate(*bad))[0] is None
    good, _ = review(MIXED, candidate(TOTAL), candidate(PARITY, TOTAL))
    assert good.status == "ready"


def test_direct_citations_are_required_even_for_fully_known_conditions():
    q = "三注，每注保留红球11，每注排除红球21，蓝球不同。"
    fake = row("avoid_red", [21], 3) | dict(sources=[2, 4])
    assert review(q, candidate(fake, count=3, use=[1, 3]))[0] is None


def test_an_invented_initial_condition_cannot_lock_an_unrelated_clause_into_repair():
    bad = candidate(TOTAL, row("small", [4], 5))
    good, check = review(MIXED, bad, candidate(TOTAL, PARITY))
    assert good and good.status == "ready" and not check.missing


def test_two_obligations_in_one_clause_keep_their_own_strength():
    q = "两注，蓝球不同，每注红球奇偶务必对半而且最好红球大小也平分。"
    parity, small = row("odd", [3], 3), row("small", [3], 3, soft=True)
    assert review(q, candidate(parity), candidate(small, parity))[0]
    for swapped in [[small], [parity, small | dict(soft=False)], [small, parity | dict(soft=True)]]:
        assert review(q, candidate(parity), candidate(*swapped))[0] is None


def test_blue_topic_wins_over_implicit_red_count_and_keeps_its_own_source():
    q = "来三张，先说蓝球，前两张优先用双数，末张请给我一个奇数。红号不要13。"
    plan, _ = review(q, candidate(count=3))
    assert [(r.target, r.kind, r.values, r.soft) for r in plan.spec.rules] == [
        (1, "blue_odd", [0], True), (2, "blue_odd", [0], True),
        (3, "blue_odd", [1], False), (0, "avoid_red", [13], False)]
    assert all("先说蓝球" in quote for quote in plan.evidence[:3])


def test_receipt_is_checked_again_even_without_original_proposal_or_citation_ids():
    plan, _ = review(GROUPS, candidate(PAIR, count=3))
    assert plan and plan.spec.rules[-1].target == 2
    plan.spec.rules.pop()
    plan.evidence.pop()
    assert checked_plan(plan, GROUPS, PlanCheck(reading=Reading(GROUPS))) is None


@pytest.mark.parametrize(("fragment", "kind", "correct", "wrong"), [
    ("红号里至少三颗在这段时间出现了五次以上", "frequency", [3, 5], [2, 5]),
    ("至少开过五次的红号请每注挑三颗", "frequency", [3, 5], [3, 6]),
    ("每个红号至少开过两次", "frequency", [6, 2], [1, 2]),
    ("红号中小号请给我一个", "small", [1], [5]),
    ("四颗偶数红球就够啦", "odd", [2], [4]),
    ("红球三区各取一对", "zones", [2, 2, 2], [1, 2, 3]),
    ("红球三个区每区分两颗", "zones", [2, 2, 2], [2, 1, 3]),
    ("任意两张红球至多能重叠一颗", "overlap", [1], [0]),
    ("红色球相互不能有重复", "overlap", [0], [1]),
    ("红色的跨度控制在23以内", "span", [5, 23], [5, 22]),
    ("红球总和不要超过118", "sum", [21, 118], [22, 118]),
])
def test_counts_are_bound_to_units_and_measurements(fragment, kind, correct, wrong):
    q = "帮忙选两张，蓝球不同。" + fragment + "。"
    good = row(kind, correct, 3)
    assert review(q, candidate(good))[0]
    assert review(q, candidate(good | dict(values=wrong)))[0] is None


def test_a_partial_reading_cannot_change_mid_repair_even_when_value_is_uncertain():
    q = "两注，蓝球不同，红球连号请少一点，红球奇偶对半。"
    limit = row("run", [2], 3)
    # The source does not settle the exact maximum. An unrelated repair
    # cannot silently change it, even when both proposals cite clause 3.
    changed = candidate(PARITY, limit | dict(values=[1]))
    result, check = review(q, candidate(limit), changed)
    assert not result and check.missing == (3,)
    split = [limit | dict(targets=[i]) for i in (1, 2)]
    assert review(q, candidate(limit), candidate(PARITY, *split))[0]


def test_two_equally_possible_antecedents_do_not_justify_choosing_one():
    q = "来三注，第一注红号保留14，第二注红号保留18，第三注红号排除那颗球。"
    assert prepare(q, Reading(q))[1] == "ball"
    first = row("keep_red", [14], 2, [1])
    other = row("keep_red", [18], 3, [2])
    for source, n in [(2, 14), (3, 18)]:
        guess = row("avoid_red", [n], 4, [3]) | dict(sources=[source, 4])
        raw = dict(status="ready", count=3, periods=None, rules=[first, other, guess])
        assert compile_plan(raw, q, PlanCheck(reading=Reading(q))) is None
    unique = q.replace("第二注红号保留18", "第二注蓝号保留08")
    plan, _ = review(unique, candidate(count=3))
    assert plan and plan.spec.rules[-1].values == [14]


ASK = INPUT | dict(include_workflow=True, include_review=True, include_gaps=True, repair_consent=True)


def payloads(offline, question):
    for call in offline.call_args_list:
        wire = call.args[0].content
        assert len(wire) + 128 <= MODES["smart"].prompt_tokens
        messages = json.loads(wire)["messages"]
        assert [m["role"] for m in messages] == ["system", "user"]
        user = json.loads(messages[1]["content"])
        assert "".join(user["clauses"].values()) == question
        yield user


@pytest.mark.anyio
@pytest.mark.parametrize("repair", [True, False])
async def test_source_derived_checks_guide_one_call_or_one_permitted_repair(site, offline, repair):
    bad = candidate(count=3, use=[2])
    offline.side_effect = patch_replies(bad, dict(id=3, op="add", rule=PAIR), dict(id=1, op="add", use=1))
    result = body(await site.http.post(PLAN, json=ASK | dict(message=GROUPS, repair_consent=repair)))
    first, *rest = payloads(offline, GROUPS)
    planned = first["planning"]
    assert planned["remaining"] == [1, 2]
    assert planned["checks"] == [dict(source=2, targets=[1, 2], kinds=["keep_red"], number=9, soft=False)]
    assert len(planned["known"]) == 2
    if repair:
        second, = rest
        hints = second.pop("feedback")
        assert first == second
        assert hints["keep_known"] == [2] and hints["fix_known"] == [1]
        assert hints["recheck"] == planned["checks"] and hints["missing"] == [2, 3]
        assert result["status"] == "ready" and result["requests"] == 2
        assert not result["review"]["complete"] and len(result["review"]["facts"]) == 2
    else:
        assert not rest and result["status"] == "clarify" and len(result["gaps"]) == 2
    assert "checks" not in result and "feedback" not in result


@pytest.mark.anyio
@pytest.mark.parametrize("change", [False, True])
async def test_no_planning_on_long_inputs_still_compares_unverified_meaning(site, offline, change):
    text = "两注，蓝球不同，红球连号请少一点，红球奇偶对半。" + "啊" * 1170
    limit = row("run", [2], 3)
    blues = row("distinct_blue", [], 2)
    initial = dict(status="ready", count=2, periods=None, rules=[blues, limit])
    fixed = initial | dict(rules=[blues, limit | dict(values=[1 if change else 2]), PARITY])
    offline.side_effect = [reply(initial), reply(fixed)]
    result = body(await site.http.post(PLAN, json=ASK | dict(message=text)))
    one, two = payloads(offline, text)
    assert "planning" not in one and "planning" not in two and result["requests"] == 2
    assert not {"keep_known", "fix_known"}.intersection(two["feedback"])
    if change:
        assert result["status"] == "clarify" and result["gaps"] == ["红球连号请少一点"]
    else:
        assert result["status"] == "ready" and len(result["spec"]["rules"]) == 3


@pytest.mark.anyio
async def test_trimming_duplicate_verified_rules_cannot_disable_revalidation(site, offline):
    # The compact ready example leaves more room. Force the correction
    # past the byte budget even when the first proposal uses that example.
    size = 16
    text = "来两注，" + "".join(f"排除红球{i:02}，" for i in range(1, size)) + "蓝号不同。"
    offline.side_effect = patch_replies(candidate(use=list(range(1, size))), dict(id=size, op="add", use=size),
                                        dict(id=1, op="remove"))
    result = body(await site.http.post(PLAN, json=ASK | dict(message=text)))
    one, two = payloads(offline, text)
    assert one["planning"] == two["planning"] and len(one["planning"]["known"]) == size
    assert two["feedback"]["verified_rules"] == [] and two["feedback"]["fix_known"] == [size]
    assert result["status"] == "clarify" and result["gaps"] == ["排除红球01"]
    assert site.budget.snapshot()["failed"] == offline.call_count == 2


@pytest.mark.anyio
async def test_a_correction_that_cannot_fit_is_not_charged_or_sent(site, offline):
    q = "两注，蓝球不同，每注红色奇偶请对半分。" + "啊" * 1550
    offline.side_effect = [reply(dict(status="ready", count=2, periods=None, rules=[row("distinct_blue", [], 2)]))]
    result = body(await site.http.post(PLAN, json=ASK | dict(message=q)))
    first, = payloads(offline, q)
    assert "planning" not in first and result["status"] == "clarify" and not result["spec"]
    assert site.budget.snapshot()["attempts"] == result["requests"] == 1


@pytest.mark.parametrize("prefix", ["如果", "假如", "要是"])
def test_a_conditional_preference_is_not_a_request_prefix(prefix):
    q = f"来两注，蓝球不同，{prefix}红号的跨度能控制在17到25就更好。"
    span = row("span", [17, 25], 3, soft=True)
    assert review(q, candidate(span))[0]
    assert review(q, candidate(span | dict(soft=False)))[0] is None


@pytest.mark.parametrize("pool", ["蓝色从03和15里面任选", "蓝号我只考虑15或03"])
def test_an_allowed_blue_pool_cannot_absorb_a_red_number_or_become_exclusions(pool):
    q = f"挑两组，红球固定08，{pool}。"
    choose = row("keep_blue", [3, 15], 3)
    assert review(q, candidate(choose))[0]
    for bad in [choose | dict(kind="avoid_blue"), choose | dict(values=[8, 3, 15], sources=[2, 3])]:
        assert review(q, candidate(bad))[0] is None


@pytest.mark.parametrize("amount,hits", [(1, 7), (2, 5), (4, 2)])
def test_binding_two_classifier_units_across_a_comma(amount, hits):
    q = f"两张，蓝球不同，每张至少选{amount}个红球，各自至少出现过{hits}次。"
    frequency = row("frequency", [amount, hits], 4) | dict(sources=[3, 4])
    assert review(q, candidate(frequency))[0]
    for values in ([amount + 1, hits], [amount, hits + 1]):
        assert review(q, candidate(frequency | dict(values=values)))[0] is None


@pytest.mark.parametrize("colour,kind,values", [("蓝", "distinct_blue", []), ("红", "overlap", [0])])
@pytest.mark.parametrize("negative", ["不能", "不许", "别", "不得"])
def test_a_negated_pair_predicate_keeps_its_colour(colour, kind, values, negative):
    text = f"来三注，每注红球三个偶数。{colour}号相互可{negative}重。"
    relation = row(kind, values, 3)
    plan, _ = review(text, candidate(relation, count=3))
    assert plan and plan.status == "ready"
    assert not review(text, candidate(count=3))[0]
    assert review("来三注，每注红球三个偶数。蓝球不重要。", candidate(count=3))[0]


@pytest.mark.parametrize("topic,continuation,need", [
    ("第二张红球要排除前面一个", "选哪个还没想好", "ball"),
    ("蓝号选其中一颗", "哪颗待定", "ball"),
    ("蓝号指定为06", "哪一张还没想好", "subject"),
    ("红球留12", "用哪组待定", "subject"),
    ("要看的期数", "还没想好", "periods"),
    ("红球出现次数", "没想好", "conditions"),
])
def test_pending_dimension_follows_the_adjacent_noun_not_the_model(topic, continuation, need):
    q = f"做两张，{topic}，{continuation}。"
    assert prepare(q, Reading(q))[1] == need
