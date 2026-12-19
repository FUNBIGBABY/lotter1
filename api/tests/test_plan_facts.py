"""Check meaning by perturbing independent dimensions while keeping JSON valid."""

from itertools import product

import pytest

from app.intent_plan import PlanCheck, checked_plan, compile_plan
from app.plan_facts import source_facts
from app.plan_repair import feedback
from app.plan_sources import explicit_count
from tests.test_plan_sources import compile_ok, item, proposal, refused


@pytest.mark.parametrize(("value", "action", "colour", "soft", "position"), list(product(
    [4, 11], ["keep", "avoid"], ["red", "blue"], [True, False], [1, 2])))
def test_one_changed_axis_must_invalidate_an_otherwise_well_formed_proposal(value, action, colour, soft, position):
    verb = "避开" if action == "avoid" else "保留"
    label = "红球" if colour == "red" else "蓝球"
    strength = "尽量" if soft else "必须"
    question = f"给我两份，第{position}份{strength}{verb}{label}{value:02}。"
    other = "blue" if colour == "red" else "red"
    inverse = "keep" if action == "avoid" else "avoid"
    rule = item(action + "_" + colour, [value], [position], [2], soft=soft)
    ok = proposal(rule, count=2)
    plan = compile_ok(question, ok)
    for change in [dict(kind=action + "_" + other), dict(kind=inverse + "_" + colour),
                   dict(soft=not soft), dict(values=[value + 1]), dict(targets=[0]), dict(targets=[3 - position])]:
        refused(question, proposal(rule | change, count=2))
    # A constructed PlanResult cannot bypass the independent service check.
    plan.spec.rules[0].soft = not soft
    assert checked_plan(plan, question) is None


def test_shared_lists_split_join_and_order_have_the_same_coverage():
    question = "选三注，每注红球０４、18都保留，每注排除蓝球03和11。"
    a = item("keep_red", [4, 18], [0], [2])
    b = item("avoid_blue", [11, 3], [1, 2, 3], [3])
    compile_ok(question, proposal(a, b))
    split = [a | dict(values=[v], targets=[i]) for v in [18, 4] for i in [2, 3, 1]]
    compile_ok(question, proposal(b, *split))
    assert refused(question, proposal(b, *split[1:])) == "PLAN_TARGET"
    assert refused(question, proposal(a)) == "PLAN_BALL"


def test_ball_alternatives_cannot_be_narrowed_split_into_constraints_or_replaced_with_parity():
    question = "三注，蓝球在02和10里挑。"
    pool = item("keep_blue", [10, 2], [0], [2])
    compile_ok(question, proposal(pool))
    for alternatives in [[pool | dict(values=[2])], [pool | dict(values=[n]) for n in [2, 10]],
                         [item("blue_odd", [0], [0], [2])]]:
        assert refused(question, proposal(*alternatives)) == "PLAN_BALL"


@pytest.mark.parametrize("label", ["蓝号不是04就是09", "不是蓝球09就是蓝球04", "蓝色不是０９号就是０４号"])
def test_disjunction_and_verb_final_requirements_do_not_flip_polarity(label):
    text = f"来一张，{label}，红球04别带上，红球09就一定得选。"
    pool = item("keep_blue", [4, 9], [0], [2])
    exclude = item("avoid_red", [4], [0], [3])
    include = item("keep_red", [9], [0], [4])
    compile_ok(text, proposal(pool, exclude, include, count=1))
    assert refused(text, proposal(pool | dict(values=[4]), exclude, include, count=1)) == "PLAN_BALL"
    assert refused(text, proposal(pool, include, count=1)) == "PLAN_BALL"
    assert refused(text, proposal(pool, exclude, count=1)) == "PLAN_BALL"


@pytest.mark.parametrize("label", ["蓝号不是04，是09", "不是红球04就是蓝球09", "不是04就是09"])
def test_corrections_and_unknown_colours_cannot_be_certified_as_blue_choices(label):
    assert not source_facts(label, 1).rules


def test_requirements_sharing_a_number_need_the_right_reference():
    q = "来两注，保留红球08，排除蓝球08。"
    a, b = item("keep_red", [8], [0], [2]), item("avoid_blue", [8], [0], [3])
    compile_ok(q, proposal(a, b, count=2))
    assert refused(q, proposal(a | dict(sources=[3]), b | dict(sources=[2]), count=2)) == "PLAN_EVIDENCE"
    assert refused(q, proposal(a, b, item("odd", [3], [0], [2]), count=2)) == "PLAN_MEASURE"


def test_unknown_phrasing_is_open_for_review_but_cannot_hide_an_explicit_obligation():
    q = "三注，保留红球19，红色奇偶来个对半分。"
    a, b = item("keep_red", [19], [0], [2]), item("odd", [3], [0], [3])
    assert not source_facts(q, 3).complete
    compile_ok(q, proposal(b, a))
    assert refused(q, proposal(b)) == "PLAN_BALL"
    assert refused(q, proposal(a, b | dict(sources=[2]))) == "PLAN_MEASURE"


@pytest.mark.parametrize(("text", "kind", "values", "bad"), [
    ("红球总和95到115", "sum", [95, 115], [95, 120]),
    ("跨度10至23", "span", [10, 23], [11, 23]),
    ("三区1比3比2", "zones", [1, 3, 2], [3, 2, 1]),
    ("红球四个大号", "small", [2], [4]),
    ("蓝球用双数", "blue_odd", [0], [1]),
    ("不能三连号", "run", [2], [3]),
])
def test_quantity_dimension_and_strength_are_checked_together(text, kind, values, bad):
    q = "两张，尽量" + text
    correct = item(kind, values, [0], [2], soft=True)
    compile_ok(q, proposal(correct, count=2))
    for change in (dict(soft=False), dict(values=bad)):
        assert refused(q, proposal(correct | change, count=2)) == "PLAN_MEASURE"


def test_inferred_targets_and_feedback_use_only_the_original_question():
    question = "来四张，中间两张留红球08，其余两张尽量排除红球08。"
    assert explicit_count(question) == 4
    check = PlanCheck(requests=1)
    bad = proposal(item("keep_blue", [8], [1], [2]), count=5)
    assert compile_plan(bad, question, check) is None
    hints = feedback(question, check)
    assert hints["verified_rules"] == [item("keep_red", [8], [2, 3], [2]),
                                       item("avoid_red", [8], [1, 4], [3], soft=True)]
    assert not hints["explicit_targets"]
    compile_ok(question, proposal(*hints["verified_rules"], count=4))


def test_feedback_is_bounded_even_with_many_individually_valid_clauses():
    question = "来三注，" + "每注保留红球08，" * 44
    hints = feedback(question, PlanCheck(requests=1, correctable=True, stage="PLAN_SCHEMA"))
    assert hints["verified_rules"] == []


def test_no_anchors_from_guesswork_or_unknown_language():
    msg = "给我整几张，最后一张保留红球17，其他的自己定。"
    assert not feedback(msg, PlanCheck(requests=1, correctable=True, stage="PLAN_TARGET"))["verified_rules"]


def test_cross_clause_pronoun_does_not_get_certified_as_a_new_numerical_fact():
    facts = source_facts("来三注，第一注带红球17，第三注不要它。", 3)
    assert not facts.complete
    assert [r.directive() for r in facts.rules] == [item("keep_red", [17], [1], [2])]


@pytest.mark.parametrize(("label", "pool", "other"), [
    ("前两张", [1, 2], 3), ("最后两张", [2, 3], 1), ("第一、三张", [1, 3], 2),
])
def test_free_order_is_a_property_of_the_relevant_subset_only(label, pool, other):
    q = f"做三张，第{other}张蓝球固定12；{label}蓝球一个用04，一个用07，先后不限；蓝球互不相同"
    fixed = item("keep_blue", [12], [other], [2])
    common = item("keep_blue", [4, 7], pool, [3, 4, 5])
    relation = item("distinct_blue", [], [0], [6])
    compile_ok(q, proposal(fixed, common, relation))
    for a, b in [(4, 7), (7, 4)]:
        one = common | dict(values=[a], targets=pool[:1])
        two = common | dict(values=[b], targets=pool[1:])
        assert refused(q, proposal(fixed, one, two, relation)) == "PLAN_MEASURE"


def test_ordered_assignments_and_negatives_are_available_to_correction_without_model_output():
    q = "三组，蓝号按02、15、02排，前两组红球里不能出现11，末组红球一定带11。"
    hints = feedback(q, PlanCheck(requests=1, correctable=True, stage="PLAN_SCHEMA"))
    assert hints["verified_rules"] == [
        item("keep_blue", [n], [i], [2]) for i, n in enumerate([2, 15, 2], 1)
    ] + [item("avoid_red", [11], [1, 2], [3]), item("keep_red", [11], [3], [4])]
    compile_ok(q, proposal(*hints["verified_rules"]))


@pytest.mark.parametrize("field", ["kind", "soft", "targets", "values", "sources"])
def test_schema_feedback_identifies_a_field_without_echoing_provider_content(field):
    q = "来三注，第一注保留红球09"
    check = PlanCheck(requests=1)
    rule = item("keep_red", [9], [1], [2])
    assert compile_plan(proposal(rule | {field: "never-send-this"}), q, check) is None
    hints = feedback(q, check)
    assert field in hints["instruction"]
    assert hints["verified_rules"] == [rule] and "never-send-this" not in str(hints)
