"""A correction binds a single requirement to a subset of its original tickets."""

from itertools import combinations

import pytest

from app.intent_plan import PlanCheck, checked_plan, compile_plan
from app.plan_workflow import Reading, prepare
from app.ticket_solver import solve
from tests.test_ticket_solver import CTX


def proposal(text, size):
    reading = Reading(text)
    planning, need = prepare(text, reading)
    assert planning and not need
    check = PlanCheck(reading=reading)
    raw = dict(status="ready", count=size, periods=None, use="all", rules=[])
    plan = compile_plan(raw, text, check, planning=planning)
    assert plan and plan.status == "ready" and checked_plan(plan, text, check)
    return plan


@pytest.mark.parametrize(("position", "value", "expected"), [
    ("第二", "10", [5, 10, 14, 14]),
    ("第一", "10", [10, 5, 14, 14]),
    ("第二", "11", [5, 11, 14, 14]),
])
@pytest.mark.parametrize("original", ["本想用", "固定"])
def test_scoped_edit_changes_only_the_named_ticket(position, value, expected, original):
    text = f"来四注，前两注蓝球{original}05，{position}注蓝球改成{value}，后两注蓝球用14，每注红球都保留05。"
    plan = proposal(text, 4)
    blues = sorted((r.target, r.values) for r in plan.spec.rules if r.kind == "keep_blue")
    assert blues == list(enumerate(([n] for n in expected), 1))
    assert [(r.target, r.values) for r in plan.spec.rules if r.kind == "keep_red"] == [(0, [5])]
    tickets = solve(plan.spec, CTX, None, seed=47)
    assert [ticket.blue for ticket in tickets] == expected and all(5 in ticket.reds for ticket in tickets)
    # Neither restoring the old value nor dropping its unaffected recipient
    # is a valid reinterpretation, even with the entire source as evidence.
    for index in (0, 1):
        wrong = plan.model_copy(deep=True)
        wrong.spec.rules[index].target = wrong.spec.rules[1 - index].target
        wrong.evidence[index] = text
        assert checked_plan(wrong, text, PlanCheck(reading=Reading(text))) is None


def test_reinstatement_is_rejected_even_for_nonexclusive_red_numbers():
    text = "做四张，首尾两张红球原本想留09，末张红球换成24，每张蓝球都固定09。"
    plan = proposal(text, 4)
    assert [(r.kind, r.target, r.values) for r in plan.spec.rules] == [
        ("keep_red", 1, [9]), ("keep_red", 4, [24]), ("keep_blue", 0, [9])]
    assert plan.evidence[:2] == ["首尾两张红球原本想留09", "末张红球换成24"]
    tickets = solve(plan.spec, CTX, None, seed=48)
    assert all(ticket.blue == 9 for ticket in tickets)
    assert 9 in tickets[0].reds and 24 in tickets[-1].reds
    plan.spec.rules[1].values.append(9)
    plan.evidence[1] = text
    assert checked_plan(plan, text, PlanCheck(reading=Reading(text))) is None


def test_action_and_other_targets_survive_a_local_replacement():
    text = "来四注，每注红球排除24，前两注红球用05，不对，第二注的红球改为10，其余两注红球用05。"
    plan = proposal(text, 4)
    assert [(r.kind, r.target, r.values) for r in plan.spec.rules] == [
        ("avoid_red", 0, [24]), ("keep_red", 1, [5]), ("keep_red", 2, [10]),
        ("keep_red", 3, [5]), ("keep_red", 4, [5])]
    tickets = solve(plan.spec, CTX, None, seed=49)
    assert all(n in t.reds and 24 not in t.reds for n, t in zip([5, 10, 5, 5], tickets, strict=True))


def test_all_explicit_subsets_preserve_the_rest_of_the_original_group():
    def subsets(indices):
        for size in range(1, len(indices) + 1):
            yield from combinations(indices, size)

    def label(indices):
        return "第" + "、".join(map(str, indices)) + "注"

    for count in range(1, 6):
        for before in subsets(range(1, count + 1)):
            for after in subsets(before):
                text = f"来{count}注，{label(before)}红球用15，{label(after)}红球改成08。"
                facts = Reading(text).facts(count)
                actual = sorted((t, r.fact.values) for r in facts.rules for t in r.targets)
                assert actual == [(t, (8,) if t in after else (15,)) for t in before], text
                assert facts.withdrawn[2].targets == after


@pytest.mark.parametrize(("original", "revision"), [
    ("前两注蓝球用05", "后两注蓝球改成10"),
    ("前两注蓝球用05", "第二、三注蓝球改成10"),
    ("前两注蓝球用05", "蓝球改成10"),
    ("前两注蓝球用05", "第二注红球改成10"),
    ("前两注蓝球用05", "第二注蓝球别改成10"),
    ("前两注蓝球用05", "第二注蓝球改成17"),
    ("前两注蓝球用05", "第二注蓝球改成00"),
    ("前两注蓝球排除05", "第二注蓝球改成10"),
    ("前两注蓝球尽量用05", "第二注蓝球改成10"),
    ("前两注红球保留05和17", "第二注红球改成10"),
    ("前两注蓝球用05或07", "第二注蓝球改成10"),
])
def test_unresolved_edits_cannot_remove_known_requirements(original, revision):
    facts = Reading(f"来四注，{original}，{revision}。").facts(4)
    assert not facts.withdrawn
    assert facts.rules[0].targets == (1, 2)
    assert 5 in facts.rules[0].fact.values
    assert revision not in facts.certified
