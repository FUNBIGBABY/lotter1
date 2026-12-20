"""AI08 independent checks over real ticket shapes. No provider, server or storage."""

from dataclasses import replace
from itertools import combinations, product
from random import Random

import pytest

from app.assistant_models import Candidate, SuggestionContext
from app.solve_models import SolveRule, SolveSpec
from app.ticket_solver import SolveError, solve, verify_solution


CTX = SuggestionContext(
    action="ask", variant=0, required_reds=(), required_blue=None, excluded_reds=(), excluded_blues=(),
    sample_size=20, red_counts=tuple((i * 3) % 7 for i in range(1, 34)), blue_counts=(1,) * 16,
)
PREVIOUS = Candidate(reds=[4, 9, 10, 14, 22, 32], blue=10)


def rule(kind, *values, at=0, soft=False):
    return SolveRule(kind=kind, values=list(values), target=at, soft=soft)


def group(count, *rules):
    return SolveSpec(count=count, rules=list(rules))


FIVE = group(5, rule("odd", 3), rule("sum", 95, 105), rule("overlap", 2), rule("distinct_blue"))


def test_five_tickets_ten_pairwise_checks_and_replay():
    for seed in range(20):
        picks = solve(FIVE, CTX, None, seed=seed)
        assert len(picks) == len({p.blue for p in picks}) == 5
        assert all(95 <= sum(p.reds) <= 105 and sum(n % 2 for n in p.reds) == 3 for p in picks)
        overlaps = [len(set(a.reds) & set(b.reds)) for a, b in combinations(picks, 2)]
        assert len(overlaps) == 10 and max(overlaps) <= 2
        assert verify_solution(FIVE, CTX, None, picks) == [True] * 4
    assert solve(FIVE, CTX, None, seed=19) == picks
    assert solve(FIVE, CTX, None, seed=50) != picks


def test_history_threshold_and_avoid_previous_are_independent_of_the_editor():
    ctx = replace(CTX, required_reds=(2,), excluded_reds=(8,), excluded_blues=(5,))
    spec = group(3, *FIVE.rules, rule("avoid_previous"), rule("frequency", 1, 5))
    # The threshold requires at least one ball besides the common red 02.
    ctx = replace(ctx, red_counts=tuple(5 if n in (7, 15, 20, 24, 27, 30) else 0 for n in range(1, 34)))
    for pick in solve(spec, ctx, PREVIOUS, seed=7):
        assert 2 in pick.reds and 8 not in pick.reds and pick.blue not in (5, 10)
        assert set(pick.reds).isdisjoint(PREVIOUS.reds)
        assert {7, 15, 20, 24, 27, 30}.intersection(pick.reds)
        assert 95 <= sum(pick.reds) <= 105


def test_numbered_rules_preserve_original_order_even_when_last_ticket_is_tightest():
    spec = group(3, rule("odd", 3), rule("zones", 2, 2, 2), rule("run", 1), rule("small", 3),
                 rule("keep_blue", 5, 6, 8), rule("avoid_blue", 5, at=1), rule("blue_odd", 1, at=2),
                 rule("span", 28, 28, at=3), rule("keep_red", 1, 8, 13, 20, 24, 29, at=3),
                 rule("avoid_red", 1, 8, at=1), rule("keep_blue", 6, at=3), rule("distinct_blue"))
    a, b, c = solve(spec, CTX, None, seed=99)
    assert [a.blue, b.blue, c.blue] == [8, 5, 6]
    assert 1 not in a.reds and 8 not in a.reds
    assert c.reds == [1, 8, 13, 20, 24, 29]
    for pick in (a, b, c):
        assert sum(n <= 16 for n in pick.reds) == 3
        assert all((n - 1) // 11 == i // 2 for i, n in enumerate(pick.reds))
        assert all(y - x > 1 for x, y in zip(pick.reds, pick.reds[1:]))


def test_common_locks_consume_intersection_capacity_and_leave_disjoint_remainders():
    ctx = replace(CTX, required_reds=(1, 2))
    for seed in range(8):
        picks = solve(FIVE, ctx, None, seed=seed)
        assert all(set(a.reds) & set(b.reds) == {1, 2} for a, b in combinations(picks, 2))


def test_blue_reuse_is_allowed_by_default_but_whole_tickets_are_distinct():
    ctx = replace(CTX, required_blue=8)
    picks = solve(group(5, rule("run", 1)), ctx, None, seed=7)
    assert [p.blue for p in picks] == [8] * 5
    assert len({tuple(p.reds) for p in picks}) == 5
    reds = (1, 3, 5, 7, 9, 11)
    picks = solve(group(3, rule("keep_blue", 3, 4, 5)), replace(CTX, required_reds=reds), None, seed=4)
    assert all(p.reds == list(reds) for p in picks)
    assert {p.blue for p in picks} == {3, 4, 5}


@pytest.mark.parametrize("spec,reason", [
    (group(3, rule("keep_red", 8, 16, 21), rule("overlap", 2)), "共同保留 3"),
    (group(2, rule("keep_red", 8, at=2), rule("avoid_red", 8)), "第 2 注"),
    (group(2, rule("keep_blue", 10), rule("avoid_previous")), "蓝球"),
    (group(4, rule("keep_blue", 1, 2, at=1), rule("keep_blue", 1, 2, at=2),
           rule("keep_blue", 1, 2, at=4), rule("distinct_blue")), "互不相同"),
    (group(1, rule("keep_red", 1, 2, 3, 4, 5, 6, 7)), "六个号码"),
    (group(1, rule("keep_red", 1, 2, 3), rule("run", 2)), "无法同时满足"),
    (group(1, rule("span", 5, 6), rule("run", 2)), "跨度"),
    (group(1, rule("span", 33, 40)), "跨度范围"),
    (group(3, rule("odd", 4), rule("odd", 3, at=2)), "第 2 注有不同的红球奇偶"),
    (group(3, rule("small", 2), rule("small", 4, at=3)), "第 3 注有不同的红球大小"),
    (group(2, rule("zones", 2, 2, 2), rule("zones", 1, 2, 3, at=1)), "第 1 注有不同的红球三区"),
    (group(1, rule("odd", 3), rule("sum", 100, 100)), "奇偶性"),
    (group(1, rule("sum", 184, 200)), "和值"),
    (group(1, rule("sum", 40, 80), rule("sum", 81, 98)), "和值"),
    (group(2, rule("frequency", 1, 7)), "频次"),
    (group(2, rule("sum", 21, 21), rule("keep_blue", 8)), "整组"),
    (group(5, rule("overlap", 0), rule("odd", 6)), "无法同时满足"),
    (group(2, rule("small", 0), rule("keep_red", 16)), "锁定"),
])
def test_proven_conflicts_never_silently_relax(spec, reason):
    with pytest.raises(SolveError, match=reason) as caught:
        solve(spec, CTX, PREVIOUS, seed=7)
    assert caught.value.code == "SOLVE_CONFLICT" and caught.value.message == str(caught.value)


def test_soft_preferences_preserve_hard_conditions_and_record_partial_fulfilment():
    spec = group(5, *FIVE.rules, rule("run", 1, soft=True), rule("sum", 90, 90, soft=True),
                 rule("keep_blue", 8, soft=True), rule("keep_blue", 8, at=3, soft=True))
    picks = solve(spec, CTX, None, seed=6)
    assert verify_solution(spec, CTX, None, picks) == [True] * 5 + [False, False, True]
    assert picks[2].blue == 8
    assert all(95 <= sum(p.reds) <= 105 for p in picks)
    assert len({p.blue for p in picks}) == 5


@pytest.mark.parametrize("limits", [dict(max_nodes=3), dict(timeout=0)])
def test_search_limit_is_not_a_proof_and_does_not_return_an_incomplete_group(limits):
    with pytest.raises(SolveError, match="尚未找到") as caught:
        solve(FIVE, CTX, None, seed=5, **limits)
    assert caught.value.code == "SOLVE_LIMIT"


def test_exhausting_optional_search_preserves_the_already_verified_solution():
    ctx = replace(CTX, required_reds=(1, 2, 3, 4, 5, 6), required_blue=8)
    spec = group(1, rule("sum", 21, 21), rule("keep_blue", 7, soft=True))
    picks = solve(spec, ctx, None, seed=1, max_nodes=2)
    assert verify_solution(spec, ctx, None, picks) == [True, False]


@pytest.mark.parametrize("kind", ["keep_blue", "avoid_blue", "blue_odd", "distinct_blue"])
def test_blue_preferences_can_reuse_verified_reds_with_one_search_step_left(kind):
    # Three unrestricted tickets use one setup step and five seven-node paths
    # (two feasibility checks and three selections). No second red search fits.
    required = rule("run", 6) if kind == "distinct_blue" else rule("distinct_blue")
    base = solve(group(3, required), CTX, None, seed=1)
    first, second, last = (p.blue for p in base)
    values = {"keep_blue": [second], "avoid_blue": [first], "blue_odd": [1 - first % 2], "distinct_blue": []}
    preference = rule(kind, *values[kind], at=0 if kind == "distinct_blue" else 1, soft=True)
    spec = group(3, required, rule("keep_blue", last, at=3, soft=True), preference)
    assert verify_solution(spec, CTX, None, base) == [True, True, False]
    picks = solve(spec, CTX, None, seed=1, max_nodes=37)
    assert [p.reds for p in picks] == [p.reds for p in base]
    assert verify_solution(spec, CTX, None, picks) == [True, True, True]


def test_shared_blue_can_require_different_reds_to_avoid_a_duplicate_ticket():
    ctx = replace(CTX, excluded_reds=tuple(range(8, 34)))
    required = rule("run", 6)
    base = solve(group(2, required), ctx, None, seed=2)
    assert base[0].reds == base[1].reds and base[0].blue != base[1].blue
    spec = group(2, required, rule("keep_blue", 8, soft=True))
    picks = solve(spec, ctx, None, seed=2)
    assert picks[0].reds != picks[1].reds and picks[0].blue == picks[1].blue == 8
    assert verify_solution(spec, ctx, None, picks) == [True, True]


@pytest.mark.parametrize("soft", [False, True])
def test_avoidance_requires_a_verified_previous_ticket_even_if_preferred(soft):
    spec = group(1, rule("avoid_previous", soft=soft))
    with pytest.raises(SolveError, match="上期"):
        solve(spec, CTX, None, seed=7)
    with pytest.raises(ValueError):
        verify_solution(spec, CTX, None, [PREVIOUS])


@pytest.mark.parametrize("change", [
    dict(reds=[0, 1, 2, 3, 4, 5]), dict(reds=[1, 1, 2, 3, 4, 5]), dict(reds=[6, 1, 2, 3, 4, 5]),
    dict(reds=[1, 2, 3, 4, 5]), dict(blue=17), dict(blue=True),
])
def test_delivery_revalidates_even_bypassed_candidate_instances(change):
    bad = PREVIOUS.model_copy(update=change)
    with pytest.raises(ValueError):
        verify_solution(group(1, rule("run", 6)), CTX, None, [bad])


def test_delivery_rechecks_last_pair_and_live_locks():
    picks = solve(FIVE, CTX, None, seed=5)
    after = [*picks[:-1], Candidate(reds=picks[-2].reds, blue=picks[-1].blue)]
    with pytest.raises(ValueError):
        verify_solution(FIVE, CTX, None, after)
    with pytest.raises(ValueError):
        verify_solution(FIVE, CTX, None, picks[:-1])
    with pytest.raises(ValueError):
        verify_solution(group(2, rule("run", 6)), CTX, None, [picks[0], picks[0]])
    for ctx in (replace(CTX, excluded_reds=(picks[0].reds[0],)),
                replace(CTX, required_blue=picks[1].blue), replace(CTX, excluded_blues=(picks[0].blue,))):
        with pytest.raises(ValueError):
            verify_solution(FIVE, ctx, None, picks)


def test_small_pools_agree_with_exhaustive_search_even_for_unsatisfiable_constraints():
    # Compare to simple enumeration on a tiny, independently filtered universe.
    rng = Random(101)
    for seed in range(60):
        pool = set(rng.sample(range(1, 34), 9))
        ctx = replace(CTX, excluded_reds=tuple(set(range(1, 34)) - pool))
        odd, low, cap = rng.choice([2, 3, 4]), rng.randrange(65, 115), rng.randrange(2, 6)
        pinned = rng.choice(sorted(pool))
        spec = group(2, rule("odd", odd), rule("sum", low, low + 24), rule("overlap", cap),
                     rule("keep_red", pinned, at=2), rule("run", 2), rule("keep_blue", 7))
        options = [x for x in combinations(sorted(pool), 6) if sum(n % 2 for n in x) == odd and
                   low <= sum(x) <= low + 24 and all(x[i + 2] - x[i] > 2 for i in range(4))]
        possible = any(pinned in b and a != b and len(set(a) & set(b)) <= cap
                       for a, b in product(options, repeat=2))
        try:
            a, b = solve(spec, ctx, None, seed=seed)
        except SolveError as error:
            assert error.code == "SOLVE_CONFLICT" and not possible
        else:
            assert possible and tuple(a.reds) in options and tuple(b.reds) in options
            assert pinned in b.reds and len(set(a.reds) & set(b.reds)) <= cap
