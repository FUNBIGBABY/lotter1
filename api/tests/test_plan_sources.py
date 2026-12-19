"""Test the private clause protocol independently of model quality or network access."""

from itertools import permutations

import pytest

from app.intent_plan import PlanCheck, checked_plan, compile_plan
from app.plan_sources import clauses, explicit_positions, scope


def item(kind, values, targets, sources, *, soft=False):
    return dict(kind=kind, values=values, targets=targets, sources=sources, soft=soft)


def proposal(*rules, count=3):
    return dict(status="ready", count=count, rules=list(rules), periods=None)


def compile_ok(message, raw):
    check = PlanCheck()
    plan = compile_plan(raw, message, check)
    assert plan is not None, check.stage
    assert checked_plan(plan, message) == plan
    return plan


def refused(message, raw):
    check = PlanCheck()
    assert compile_plan(raw, message, check) is None
    return check.stage


@pytest.mark.parametrize("unit", ["张", "注", "份", "组"])
def test_inherit_only_the_nearest_subject_and_never_cross_a_new_sentence(unit):
    question = f"三{unit}，第1{unit}留红球20，蓝球03，第三{unit}不选红球20，蓝球07"
    keep = item("keep_red", [20], [1], [2])
    avoid = item("avoid_red", [20], [3], [4])
    first, last = item("keep_blue", [3], [1], [3]), item("keep_blue", [7], [3], [5])
    plan = compile_ok(question, proposal(keep, avoid, first, last))
    assert plan.evidence[-1] == f"第三{unit}不选红球20，蓝球07"
    assert refused(question, proposal(keep, avoid, first, last | dict(targets=[2]))) == "PLAN_TARGET"
    assert refused(question.replace("，蓝球07", "。蓝球07"), proposal(keep, avoid, first, last)) == "PLAN_TARGET"


@pytest.mark.parametrize("ticket", ["个注", "张", "组", "份"])
def test_relative_and_except_subjects_agree_across_ticket_units(ticket):
    assert scope("头一" + ticket + "和末一" + ticket, 3).targets == {1, 3}
    assert scope("中间那" + ticket, 3).targets == {2}
    assert scope("除了第二" + ticket + "以外的都要", 4).targets == {1, 3, 4}
    with pytest.raises(ValueError):
        scope("中间那" + ticket, 4)


def test_undecided_positions_or_restricted_pair_cannot_become_global():
    pending = "三份，只想有一份带红球27，哪份等我确定再说"
    assert refused(pending, proposal(item("keep_red", [27], [0], [2]))) == "PLAN_SCOPE"
    pair = "三注，第一注和第二注蓝球不同，前两注红球三奇三偶"
    assert refused(pair, proposal(item("distinct_blue", [], [0], [2]), item("odd", [3], [1, 2], [3]))) == "PLAN_TARGET"


@pytest.mark.parametrize(("label", "indices"), [
    ("从第2组起", {2, 3, 4}), ("从第三张开始", {3, 4}), ("首尾两份", {1, 4}),
    ("中间两套", {2, 3}), ("最后两注", {3, 4}), ("最开头的两注", {1, 2}),
])
def test_assignment_sets_cover_symmetric_and_suffix_groups(label, indices):
    assert scope(label, 4).targets == indices


def test_complement_of_previous_assignments_is_not_a_new_total():
    text = "给我四组，第1组和第3组保留红球25，其余两组都避开红球25"
    keep = item("keep_red", [25], [1, 3], [2])
    avoid = item("avoid_red", [25], [2, 4], [3])
    compile_ok(text, proposal(keep, avoid, count=4))
    for remaining in [[2], [4], [1, 2]]:
        assert refused(text, proposal(keep, avoid | dict(targets=remaining), count=4)) == "PLAN_TARGET"


@pytest.mark.parametrize("label", ["第2组以外", "第二组除外", "中间那组之外", "除了中间一组外"])
def test_complement_cannot_send_the_excluded_ticket_as_an_anchor(label):
    text = f"三组，{label}保留红球05，中间一组排除红球05"
    assert not explicit_positions(label)
    keep, avoid = item("keep_red", [5], [1, 3], [2]), item("avoid_red", [5], [2], [3])
    compile_ok(text, proposal(keep, avoid))
    assert refused(text, proposal(keep | dict(targets=[2]), avoid)) == "PLAN_TARGET"


def test_adding_a_requirement_to_a_ticket_is_not_an_exception():
    assert scope("第一注外加蓝球06", 3).targets == {1}


@pytest.mark.parametrize("label", ["其余那一份", "剩下的1张", "其它未点名那组"])
def test_remainder_with_determiner_is_not_the_total(label):
    text = f"第一份和第三份蓝球04，{label}蓝球15，三份都不选红球04"
    compile_ok(text, proposal(item("keep_blue", [4], [1, 3], [1]), item("keep_blue", [15], [2], [2]),
                              item("avoid_red", [4], [0], [3])))


@pytest.mark.parametrize("series", ["四、十、四", "4、10、04", "０４，１０，０４"])
def test_an_ordered_vector_is_neither_a_set_nor_a_parity(series):
    text = "做三注，蓝球按顺序用" + series + "。各注红球三奇三偶"
    odd = item("odd", [3], [0], [3])
    edges = item("keep_blue", [4], [1, 3], [2])
    middle = item("keep_blue", [10], [2], [2])
    compile_ok(text, proposal(odd, edges, middle))
    for bad in [[item("blue_odd", [0], [0], [2])], [item("keep_blue", [4, 10], [0], [2])],
                [edges | dict(targets=[1, 2]), middle | dict(targets=[3])], []]:
        assert refused(text, proposal(odd, *bad)) == "PLAN_MEASURE"


@pytest.mark.parametrize(("name", "kind", "ranges"), [
    ("红球的最大最小之差", "span", [[11, 15], [18, 25]]),
    ("红色跨度", "span", [[7, 10], [15, 18]]),
    ("红球总和", "sum", [[80, 95], [100, 115]]),
])
def test_ranges_stay_attached_to_their_measurement_and_ticket(name, kind, ranges):
    text = f"两份，{name}分开指定。" + "；".join(
        f"第{i}份在{a}至{b}" for i, (a, b) in enumerate(ranges, 1))
    first, second = [item(kind, bounds, [i], [i + 2]) for i, bounds in enumerate(ranges, 1)]
    compile_ok(text, proposal(first, second, count=2))
    changed = item("zones", [2, 2, 2], [2], [4])
    for bad in [changed, second | dict(values=ranges[0])]:
        assert refused(text, proposal(first, bad, count=2)) == "PLAN_MEASURE"


def test_ticket_units_do_not_include_counts_of_odd_or_even_balls():
    compile_ok("2单4双，来三注", proposal(item("odd", [2], [0], [1])))


def test_reversible_clause_numbering_preserves_untrusted_input_and_numeric_lists():
    text = "来三注，蓝球 ０１， 02任选；\n前两注各留红 ０９、15。 其余随意！"
    parts = clauses(text)
    assert "".join(parts.values()) == text
    assert parts["2"] == "蓝球 ０１， 02任选；"
    assert list(parts) == [str(n + 1) for n in range(len(parts))]


@pytest.mark.parametrize("name", ["注", "组", "张", "份", "套", "个方案"])
@pytest.mark.parametrize("subjects", ["第一、三", "第1和第3", "第１及３"])
def test_multiple_recipients_are_bound_to_the_same_source_before_expansion(name, subjects):
    first, second = f"{subjects}{name}留红球09", f"第2{name}排除红球09"
    message = f"来三{name}，{first}，{second}，蓝球都不同。"
    positive = item("keep_red", [9], [3, 1], [2])
    negative = item("avoid_red", [9], [2], [3])
    pair = item("distinct_blue", [], [0], [4])
    for order in permutations([positive, negative, pair]):
        plan = compile_ok(message, proposal(*order))
        assert sorted((row.target, row.kind, quote) for row, quote in zip(plan.spec.rules, plan.evidence)) == [
            (0, "distinct_blue", "蓝球都不同"), (1, "keep_red", first),
            (2, "avoid_red", second), (3, "keep_red", first),
        ]
    assert refused(message, proposal(positive | dict(targets=[1]), negative, pair)) == "PLAN_TARGET"
    assert refused(message, proposal(positive, negative | dict(sources=[2]), pair)) == "PLAN_TARGET"
    assert refused(message, proposal(positive, negative, pair, count=4)) == "PLAN_SCOPE"


@pytest.mark.parametrize(("label", "expected"), [
    ("第2至第4张", [2, 3, 4]), ("第１-３注", [1, 2, 3]), ("第一份和第三份", [1, 3]),
    ("前两套", [1, 2]), ("后三组", [3, 4, 5]), ("末注", [5]), ("首张", [1]),
])
def test_ranges_and_relative_positions(label, expected):
    assert scope(label, 5).targets == set(expected)


@pytest.mark.parametrize("targets", [[0, 1], [1, 1], [-1], [4], [True], [], 1, ["1"]])
def test_bad_recipient_cannot_degrade_to_a_global_condition(targets):
    refused("三注，第一注四奇二偶", proposal(item("odd", [4], targets, [2])))


@pytest.mark.parametrize("sources", [[0], [3], [1, 1], [True], [], {"2": 2}, ["2"]])
def test_bad_source_cannot_fall_back_to_copying_the_entire_request(sources):
    refused("三注，每注三个小号", proposal(item("small", [3], [0], sources)))


def test_a_shared_referent_keeps_its_original_span_and_each_target():
    first, second = "首张锁定蓝色12", "最后一张避开它"
    text = f"三张，{first}；{second}。"
    keep = item("keep_blue", [12], [1], [2])
    avoid = item("avoid_blue", [12], [3], [2, 3])
    implicit = compile_ok(text, proposal(keep, avoid | dict(sources=[3])))
    assert implicit.evidence[1] == first + "；" + second
    assert refused(text.replace("12", "12或13"), proposal(keep, avoid | dict(sources=[3]))) == "PLAN_BALL"
    assert refused(text.replace("它", "未知号码"), proposal(keep, avoid | dict(sources=[3]))) == "PLAN_BALL"
    plan = compile_ok(text, proposal(keep, avoid))
    assert plan.evidence == [first, first + "；" + second]


@pytest.mark.parametrize("text", ["第2张不要红球", "第2、3组不要红球", "前两套排除红球"])
def test_ticket_numbers_are_not_ball_numbers(text):
    assert refused("三套，" + text, proposal(item("avoid_red", [2], [2], [2]))) == "PLAN_BALL"


@pytest.mark.parametrize(("question", "rules"), [
    ("三注，每注红球留12，第二注去掉红球12",
     [item("keep_red", [12], [0], [2]), item("avoid_red", [12], [2], [3])]),
    ("三张，第一张和第三张蓝球06，所有蓝球不同",
     [item("keep_blue", [6], [1, 3], [2]), item("distinct_blue", [], [0], [3])]),
    ("三组，前两组红球留05、27，两两重号最多一红",
     [item("keep_red", [5, 27], [1, 2], [2]), item("overlap", [1], [0], [3])]),
    ("三份，全部三奇三偶，末份两奇四偶",
     [item("odd", [3], [0], [2]), item("odd", [2], [3], [3])]),
])
def test_cross_rule_conflict_checks_use_the_solver_domains_without_running_a_search(question, rules):
    assert refused(question, proposal(*rules)) == "PLAN_CONFLICT"
    # A preference never narrows a hard domain.
    compile_ok(question.replace("，", "，尽量", 1), proposal(rules[0] | dict(soft=True), rules[1]))


def test_bound_applies_after_expansion_and_sources_are_not_persisted_in_solver_spec():
    source = "第一至第五注均为三奇三偶"
    common = item("odd", [3], [1, 2, 3, 4, 5], [2])
    plan = compile_ok("五注，" + source, proposal(*([common] * 8), count=5))
    assert len(plan.spec.rules) == 40 and set(plan.evidence) == {source}
    assert "sources" not in plan.spec.model_dump_json()
    assert refused("五注，" + source, proposal(*([common] * 9), count=5)) == "PLAN_SCHEMA"
    assert refused("五注，" + source + "啊" * 161, proposal(common, count=5)) == "PLAN_EVIDENCE"


@pytest.mark.parametrize("status", ["clarify", "unsupported"])
def test_non_ready_proposals_must_not_hide_a_partial_rule_or_a_count(status):
    text = "选几注看心情"
    empty = dict(status=status, periods=None, count=None, rules=[])
    assert compile_ok(text, empty).spec is None
    for extra in [dict(count=1), dict(periods=5), dict(rules=[item("odd", [3], [0], [1])]),
                  dict(evidence=[text]), dict(ticket={"blue": 3})]:
        refused(text, empty | extra)
