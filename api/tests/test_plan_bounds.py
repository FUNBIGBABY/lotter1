"""AI19 preview feasibility, checked without a provider or draw data."""

from itertools import combinations
from random import Random

import pytest

from app.intent_plan import PlanCheck, compile_plan
from app.plan_workflow import Reading, prepare
from app.ticket_solver import SolveError, check_static_constraints, solve
from tests.test_ticket_solver import CTX, group, rule


@pytest.mark.parametrize(("upper", "status"), [(60, "clarify"), (65, "clarify"), (66, "ready")])
def test_sum_uses_all_six_balls_before_the_preview(upper, status):
    text = f"帮我做一注。红球必须保留13、18、29，六个红球加起来不能超过{upper}。"
    reading = Reading(text)
    planning, need = prepare(text, reading)
    check = PlanCheck(reading=reading, need=need)
    proposal = dict(status="ready", count=1, periods=None, rules=[
        dict(kind="keep_red", values=[13, 18, 29], targets=[0], sources=[2], soft=False),
        dict(kind="sum", values=[21, upper], targets=[0], sources=[3], soft=False),
    ])
    result = compile_plan(proposal, text, check, planning=planning)
    assert result.status == status
    if status == "ready":
        assert solve(result.spec, CTX, None, seed=2)[0].reds == [1, 2, 3, 13, 18, 29]
    else:
        assert check.need == "conflict" and not check.correctable
        assert result.spec is None and not result.evidence


@pytest.mark.parametrize("rules", [
    [rule("keep_red", 1, 2, 3), rule("sum", 103, 183, at=2)],
    [rule("avoid_red", 1, 2, at=2), rule("sum", 21, 32)],
    [rule("keep_red", 1), rule("keep_red", 33, at=2), rule("span", 5, 31)],
    [rule("avoid_red", 1, at=2), rule("span", 32, 32)],
    [rule("keep_red", 1, 2, 3, 4, 5, 6, at=2), rule("span", 6, 32)],
    # Both bounds alone are possible, but span five forces six consecutive
    # numbers. Their sums skip the entire interval from 22 to 26.
    [rule("sum", 22, 26), rule("span", 5, 5, at=2)],
])
def test_common_and_individual_rules_are_combined_per_ticket(rules):
    with pytest.raises(SolveError, match="第 2 注"):
        check_static_constraints(group(3, *rules))


def test_soft_rules_and_history_do_not_narrow_the_static_domain():
    check_static_constraints(group(1, rule("keep_red", 1, 2, 3, 4, 5, 6),
                                   rule("avoid_red", 1, soft=True), rule("sum", 22, 23, soft=True),
                                   rule("span", 6, 8, soft=True), rule("frequency", 6, 20),
                                   rule("avoid_previous")))


def test_exact_agreement_with_small_pools_for_locks_exclusions_sum_and_span():
    rng = Random(1966)
    for i in range(180):
        pool = sorted(rng.sample(range(1, 34), 9))
        sample = sorted(rng.sample(pool, 6))
        pinned = set(rng.sample(sample, i % 7))
        total, span = sum(sample), sample[-1] - sample[0]
        lo, hi = (total, total) if i % 2 else sorted(rng.sample(range(21, 184), 2))
        first, last = (span, span) if i % 3 else sorted(rng.sample(range(5, 33), 2))
        rules = [rule("avoid_red", *sorted(set(range(1, 34)) - set(pool))),
                 rule("sum", lo, hi), rule("span", first, last)]
        if pinned:
            rules.append(rule("keep_red", *sorted(pinned)))
        possible = any(pinned.issubset(reds) and lo <= sum(reds) <= hi and first <= reds[-1] - reds[0] <= last
                       for reds in combinations(pool, 6))
        try:
            check_static_constraints(group(1, *rules))
        except SolveError:
            assert not possible
        else:
            assert possible
