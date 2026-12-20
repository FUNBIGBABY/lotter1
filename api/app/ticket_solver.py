"""Bounded local search. Only the separate array-based verifier can approve a group."""

from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass, field
from itertools import combinations
from math import comb
from random import Random
from time import monotonic

from .assistant_models import Candidate, SuggestionContext
from .solve_models import SolveRule, SolveSpec
from .ticket_facts import ticket_facts


class SolveError(Exception):
    def __init__(self, message: str, code: str = "SOLVE_CONFLICT"):
        self.code = code
        self.message = message
        super().__init__(message)


@dataclass
class _Budget:
    nodes: int
    deadline: float

    def step(self) -> None:
        self.nodes -= 1
        if self.nodes < 0 or monotonic() >= self.deadline:
            raise SolveError("本次搜索达到上限，尚未找到完整方案。可按原条件再试，或调整条件。", "SOLVE_LIMIT")


def _mask(numbers: Iterable[int]) -> int:
    return sum(1 << (n - 1) for n in numbers)


def _numbers(bits: int) -> list[int]:
    result = []
    while bits:
        low = bits & -bits
        result.append(low.bit_length())
        bits ^= low
    return result


_ALL = (1 << 33) - 1
_ODD = _mask(range(1, 34, 2))
_SMALL = _mask(range(1, 17))
_ZONES = tuple(_mask(range(i, i + 11)) for i in (1, 12, 23))
_EXACT = {"odd": "红球奇偶", "small": "红球大小", "zones": "红球三区", "blue_odd": "蓝球单双"}


@dataclass
class _Slot:
    index: int
    locked: int
    allowed: int
    blues: list[int]
    # Inclusive lower and upper counts for each subset of the red pool.
    quotas: list[tuple[int, int, int]] = field(default_factory=list)
    low: int = 21
    high: int = 183
    min_span: int = 5
    max_span: int = 32
    run: int = 6


def _domain(index: int, rules: list[SolveRule], ctx: SuggestionContext, previous: Candidate | None,
            rng: Random) -> _Slot:
    blues = set(range(1, 17)).difference(ctx.excluded_blues)
    if ctx.required_blue is not None:
        blues.intersection_update([ctx.required_blue])
    slot = _Slot(index, _mask(ctx.required_reds), _ALL & ~_mask(ctx.excluded_reds), [])
    label = f"第 {index + 1} 注"
    exact: dict[str, list[int]] = {}
    for rule in rules:
        if rule.target not in (0, index + 1):
            continue
        v = rule.values
        if rule.kind in _EXACT:
            if exact.setdefault(rule.kind, v) != v:
                raise SolveError(f"{label}有不同的{_EXACT[rule.kind]}要求，请核对共用和单注条件。")
        match rule.kind:
            case "keep_red":
                slot.locked |= _mask(v)
            case "avoid_red":
                slot.allowed &= ~_mask(v)
            case "keep_blue":
                blues.intersection_update(v)
            case "avoid_blue":
                blues.difference_update(v)
            case "avoid_previous":
                slot.allowed &= ~_mask(previous.reds)
                blues.discard(previous.blue)
            case "blue_odd":
                blues.intersection_update(range(2 - v[0], 17, 2))
            case "odd":
                slot.quotas.append((_ODD, v[0], v[0]))
            case "small":
                slot.quotas.append((_SMALL, v[0], v[0]))
            case "zones":
                slot.quotas.extend((mask, n, n) for mask, n in zip(_ZONES, v))
            case "frequency":
                eligible = _mask(n for n, hits in enumerate(ctx.red_counts, 1) if hits >= v[1])
                if (eligible & slot.allowed).bit_count() < v[0]:
                    raise SolveError(f"第 {index + 1} 注可选红球中，开出至少 {v[1]} 次的不足 {v[0]} 个。请调整频次或样本。")
                slot.quotas.append((eligible, v[0], 6))
            case "sum":
                slot.low, slot.high = max(slot.low, v[0]), min(slot.high, v[1])
            case "span":
                slot.min_span, slot.max_span = max(slot.min_span, v[0]), min(slot.max_span, v[1])
            case "run":
                slot.run = min(slot.run, v[0])

    if slot.locked & ~slot.allowed or slot.locked.bit_count() > 6 or slot.allowed.bit_count() < 6:
        raise SolveError(label + "的红球保留和排除条件无法组成六个号码，请检查锁定和避开要求。")
    if not blues:
        raise SolveError(label + "没有可用蓝球，请检查蓝球锁定、排除和单双条件。")
    if slot.low > slot.high:
        raise SolveError(label + "的和值范围没有交集，六个红球的和值在 21 至 183 之间。")
    if "odd" in exact and slot.low == slot.high and slot.low % 2 != exact["odd"][0] % 2:
        raise SolveError(label + "的和值与奇数个数奇偶性不同，请调整和值或奇偶条件。")
    if slot.max_span < slot.min_span:
        raise SolveError(label + "的跨度范围没有交集，六个红球的跨度在 5 至 32 之间。")
    if slot.max_span < 5 + 5 // slot.run:
        raise SolveError(label + "的跨度和连号限制无法同时满足，请核对范围。")
    for mask, minimum, maximum in slot.quotas:
        if minimum == 6:
            slot.allowed &= mask
        if maximum == 0:
            slot.allowed &= ~mask
    if slot.locked & ~slot.allowed or slot.allowed.bit_count() < 6:
        raise SolveError(label + "的可用红球与形态或频次条件冲突，请检查锁定和排除条件。")
    slot.blues = sorted(blues)
    rng.shuffle(slot.blues)
    return slot


def _reds(slot: _Slot, others: Iterable[int], cap: int, rng: Random, budget: _Budget) -> Iterator[int]:
    constraints = slot.quotas + [(mask, 0, cap) for mask in others if mask and cap < 6]

    def visit(chosen: int, pool: int, total: int) -> Iterator[int]:
        budget.step()
        left = 6 - chosen.bit_count()
        if total > slot.high:
            return
        first, last = (chosen & -chosen).bit_length(), chosen.bit_length()
        if chosen:
            if last - first > slot.max_span:
                return
            if left and slot.max_span < 32:
                pool &= (1 << (first + slot.max_span)) - 1
                pool &= ~((1 << max(0, last - slot.max_span - 1)) - 1)
            if slot.run < 6:
                starts = chosen
                for distance in range(1, slot.run + 1):
                    starts &= chosen >> distance
                if starts:
                    return
        for mask, minimum, maximum in constraints:
            have = (mask & chosen).bit_count()
            if have > maximum or have + min(left, (pool & mask).bit_count()) < minimum:
                return
            if have == maximum:
                pool &= ~mask
            if have + left == minimum:
                pool &= mask
        if not left:
            if total >= slot.low and last - first >= slot.min_span:
                yield chosen
            return
        if left == 1:
            # Only one addend is missing. Filter its inclusive range directly.
            pool &= (1 << (slot.high - total)) - 1
            pool &= ~((1 << max(0, slot.low - total - 1)) - 1)
        if pool.bit_count() < left:
            return
        options = _numbers(pool)
        if total + sum(options[:left]) > slot.high or total + sum(options[-left:]) < slot.low:
            return
        # Include this ball or remove it from the rest of this branch. Each
        # subset appears once, with no preference for low or high numbers.
        rng.shuffle(options)
        for n in options[:len(options) - left + 1]:
            bit = 1 << (n - 1)
            pool ^= bit
            yield from visit(chosen | bit, pool, total + n)

    yield from visit(slot.locked, slot.allowed & ~slot.locked, sum(_numbers(slot.locked)))


def _blues(slots: list[_Slot], reds: dict[int, int], distinct: bool) -> dict[int, int] | None:
    # Match each ticket to an available blue. Equal blues are allowed by
    # default, except when they would duplicate an entire ticket.
    owner: dict[tuple[int, int], int] = {}

    def match(i: int, seen: set[tuple[int, int]]) -> bool:
        for blue in slots[i].blues:
            key = (0 if distinct else reds[i], blue)
            if key not in seen:
                seen.add(key)
                if key not in owner or match(owner[key], seen):
                    owner[key] = i
                    return True
        return False

    if all(match(i, set()) for i in reds):
        return {i: blue for (_, blue), i in owner.items()}
    return None


def _disjoint_possible(remaining: list[_Slot], unavailable: int) -> bool:
    """Bound the sum of all free reds when locks already consume every pair's cap."""
    pool = needed = locked_sum = 0
    for slot in remaining:
        pool |= slot.allowed
        needed += 6 - slot.locked.bit_count()
        locked_sum += sum(_numbers(slot.locked))
    free = _numbers(pool & ~unavailable)
    return len(free) >= needed and (
        not needed or (locked_sum + sum(free[-needed:]) >= sum(s.low for s in remaining)
                       and locked_sum + sum(free[:needed]) <= sum(s.high for s in remaining)))


def _domains(count: int, rules: list[SolveRule], ctx: SuggestionContext, previous: Candidate | None,
             rng: Random) -> tuple[list[_Slot], int, bool, bool]:
    cap = min((r.values[0] for r in rules if r.kind == "overlap"), default=6)
    distinct = any(r.kind == "distinct_blue" for r in rules)
    slots = [_domain(i, rules, ctx, previous, rng) for i in range(count)]
    disjoint = cap < 6
    for a, b in combinations(slots, 2):
        shared = (a.locked & b.locked).bit_count()
        if shared > cap:
            raise SolveError(f"第 {a.index + 1} 注与第 {b.index + 1} 注已共同保留 {shared} 个红球，"
                             f"超过重合上限 {cap} 个。请减少共同保留或调整上限。")
        if shared < cap:
            disjoint = False
    if distinct and _blues(slots, dict.fromkeys(range(count), 0), True) is None:
        raise SolveError("可选蓝球无法分配到各注且互不相同，请核对蓝球锁定、排除或互异要求。")

    return slots, cap, distinct, disjoint


def _sum_span_possible(slot: _Slot) -> bool:
    """Exact for locks, exclusions, sum and span alone. Other rules can only narrow this set."""
    if (slot.low, slot.high, slot.min_span, slot.max_span) == (21, 183, 5, 32):
        return True
    pool = _numbers(slot.allowed)
    locked = set(_numbers(slot.locked))
    first_lock, last_lock = min(locked, default=33), max(locked, default=0)
    sums = (1 << (slot.high + 1)) - (1 << slot.low)
    # Fix the smallest ball. Bit s of reachable[k] records whether k balls
    # including all locks seen so far can sum to s. At most 33 pool entries
    # and five small integer masks, independent of the solver search budget.
    for i, first in enumerate(pool[:-5]):
        if first > first_lock:
            break
        reachable = [0, 1 << first, 0, 0, 0, 0]
        for n in pool[i + 1:]:
            span = n - first
            if span > slot.max_span:
                break
            if n >= last_lock and span >= slot.min_span and (reachable[5] << n) & sums:
                return True
            # Descending order uses n once. A lock forbids the skip branch.
            for k in range(5, 0, -1):
                take = reachable[k - 1] << n
                reachable[k] = take if n in locked else reachable[k] | take
    return False


def check_static_constraints(spec: SolveSpec) -> None:
    """Check only contradictions provable without a draft, history or a search."""
    rules = [r for r in spec.rules if not r.soft and r.kind not in ("frequency", "avoid_previous")]
    empty = SuggestionContext(action="ask", variant=0, required_reds=(), required_blue=None,
                              excluded_reds=(), excluded_blues=(), sample_size=0, red_counts=(), blue_counts=())
    slots, *_ = _domains(spec.count, rules, empty, None, Random(0))
    for slot in slots:
        if not _sum_span_possible(slot):
            raise SolveError(f"第 {slot.index + 1} 注的可用红球无法同时满足必留、和值和跨度要求，请核对条件。")


def _search(count: int, rules: list[SolveRule], ctx: SuggestionContext, previous: Candidate | None,
            rng: Random, budget: _Budget, *, reuse_reds: Sequence[Candidate] | None = None) -> list[Candidate]:
    budget.step()
    slots, cap, distinct, disjoint = _domains(count, rules, ctx, previous, rng)

    def complete(reds: dict[int, int]) -> list[Candidate] | None:
        blues = _blues(slots, reds, distinct)
        if blues is None:
            return None
        return [Candidate(reds=_numbers(reds[i]), blue=blues[i]) for i in range(count)]

    if reuse_reds is not None:
        # Only the blue constraints changed. Try matching the entire group in
        # place, keeping original blues where possible. Identical red sets may
        # need different reds to permit the same blue, so keep the full fallback.
        for slot, pick in zip(slots, reuse_reds):
            slot.blues.sort(key=lambda blue: blue != pick.blue)
        if answer := complete({i: _mask(p.reds) for i, p in enumerate(reuse_reds)}):
            return answer

    def size(slot: _Slot) -> int:
        return comb(slot.allowed.bit_count() - slot.locked.bit_count(), 6 - slot.locked.bit_count())

    # Place constrained tickets first, then restore the user's original order.
    order = sorted(slots, key=lambda s: (size(s), s.high - s.low, -len(s.quotas)))
    assigned: dict[int, int] = {}
    unavailable = 0
    for s in slots:
        unavailable |= s.locked

    def options(slot: _Slot) -> Iterator[int]:
        others = (assigned.get(s.index, s.locked) for s in slots if s is not slot)
        return _reds(slot, others, cap, rng, budget)

    def place(used: int) -> list[Candidate] | None:
        if len(assigned) == count:
            return complete(assigned)
        if disjoint and not _disjoint_possible(order[len(assigned):], used):
            return None
        slot = order[len(assigned)]
        for reds in options(slot):
            duplicate = not distinct and reds in assigned.values()
            assigned[slot.index] = reds
            if not duplicate or _blues(slots, assigned, False) is not None:
                answer = place(used | reds)
                if answer:
                    return answer
            del assigned[slot.index]
        return None

    # A later ticket may already be impossible on its own. Establish that
    # before trying thousands of choices for an unrelated earlier ticket.
    for slot in order[1:]:
        if next(options(slot), None) is None:
            raise SolveError(f"第 {slot.index + 1} 注的红球无法同时满足形态、锁排和整组限制，请核对条件。")
    result = place(unavailable)
    if result is None:
        raise SolveError("保留、排除、形态和整组条件无法同时满足，请检查各注条件与允许的重合数。")
    return result


def _satisfied(rule: SolveRule, picks: Sequence[Candidate], ctx: SuggestionContext, previous: Candidate | None) -> bool:
    v = rule.values
    if rule.kind == "overlap":
        return all(len(set(a.reds).intersection(b.reds)) <= v[0] for a, b in combinations(picks, 2))
    if rule.kind == "distinct_blue":
        return len({p.blue for p in picks}) == len(picks)

    def matches(pick: Candidate) -> bool:
        facts = ticket_facts(pick)
        match rule.kind:
            case "keep_red":
                return set(v).issubset(pick.reds)
            case "avoid_red":
                return set(v).isdisjoint(pick.reds)
            case "keep_blue":
                return pick.blue in v
            case "avoid_blue":
                return pick.blue not in v
            case "avoid_previous":
                return set(previous.reds).isdisjoint(pick.reds) and pick.blue != previous.blue
            case "frequency":
                return sum(ctx.red_counts[n - 1] >= v[1] for n in pick.reds) >= v[0]
            case "blue_odd":
                return pick.blue % 2 == v[0]
            case "odd":
                return facts.odd == v[0]
            case "small":
                return facts.small == v[0]
            case "zones":
                return list(facts.zones) == v
            case "sum":
                return v[0] <= facts.total <= v[1]
            case "span":
                return v[0] <= facts.span <= v[1]
            case "run":
                return facts.longest_run <= v[0]
        raise ValueError("无法核对这项条件")

    return matches(picks[rule.target - 1]) if rule.target else all(map(matches, picks))


def verify_solution(spec: SolveSpec, ctx: SuggestionContext, previous: Candidate | None,
                    picks: Sequence[Candidate]) -> list[bool]:
    """Recompute every rule from the delivered arrays. Never trust search state."""
    if len(picks) != spec.count or spec.needs_previous() and previous is None:
        raise ValueError("注数或上期依据不符")
    seen = set()
    for pick in picks:
        if type(pick) is not Candidate:
            raise ValueError("无效的候选")
        Candidate.model_validate(pick.model_dump())
        key = (*pick.reds, pick.blue)
        if (key in seen or not set(ctx.required_reds).issubset(pick.reds) or ctx.required_blue not in (None, pick.blue)
                or set(ctx.excluded_reds).intersection(pick.reds) or pick.blue in ctx.excluded_blues):
            raise ValueError("整注重复或未遵守本次锁定与排除条件")
        seen.add(key)
    outcomes = [_satisfied(rule, picks, ctx, previous) for rule in spec.rules]
    if any(not ok and not rule.soft for ok, rule in zip(outcomes, spec.rules)):
        raise ValueError("候选未满足全部必要条件")
    return outcomes


def solve(spec: SolveSpec, ctx: SuggestionContext, previous: Candidate | None, *, seed: int,
          max_nodes: int = 80_000, timeout: float = 0.45) -> list[Candidate]:
    """Secure a complete valid group first. Spend only remaining budget on preferences."""
    if spec.needs_previous() and previous is None:
        raise SolveError("缺少已核实的紧邻上期，无法核对避开上期要求。")
    rng, budget = Random(seed), _Budget(max_nodes, monotonic() + timeout)
    required = [r for r in spec.rules if not r.soft]
    result = _search(spec.count, required, ctx, previous, rng, budget)
    outcomes = verify_solution(spec, ctx, previous, result)
    # Add preferences in request order, preserving every rule already met.
    # An interrupted optional search must never displace the verified group.
    for i, rule in enumerate(spec.rules):
        if outcomes[i]:
            continue
        preferred = [r for r, ok in zip(spec.rules, outcomes) if ok] + [rule]
        blue_only = rule.kind in ("keep_blue", "avoid_blue", "blue_odd", "distinct_blue")
        try:
            proposed = _search(spec.count, preferred, ctx, previous, rng, budget,
                               reuse_reds=result if blue_only else None)
        except SolveError as error:
            if error.code == "SOLVE_LIMIT":
                break
            continue
        outcomes = verify_solution(spec, ctx, previous, proposed)
        result = proposed
    return result
