"""AI25. A correction in a new request needs its own original choice and scope."""

import pytest

from app.intent_plan import PlanCheck, checked_plan, compile_plan
from app.plan_workflow import Reading, prepare
from app.ticket_solver import solve
from tests.test_ticket_solver import CTX


def check(text, count, *rules):
    reading = Reading(text)
    planning, need = prepare(text, reading)
    stage = PlanCheck(reading=reading, need=need, requests=1, include_gaps=True)
    proposal = dict(status="ready", rules=list(rules), count=count, periods=None)
    result = compile_plan(proposal, text, stage, planning=planning, retain_sources=True)
    if result and result.status == "ready":
        assert checked_plan(result, text, PlanCheck(reading=Reading(text))) == result
        return result


def rule(kind, number, sources, targets=(0,)):
    return dict(kind=kind, values=[number], sources=sources, targets=list(targets), soft=False)


@pytest.mark.parametrize("count,subject,position,old,new", [
    (3, "中间那注", 2, 4, 13),
    (5, "最后那注", 5, 11, 2),
])
def test_current_group_change_preserves_other_slots(count, subject, position, old, new):
    total = "三" if count == 3 else "五"
    text = f"{total}注蓝球原本都选{old:02d}。想了想，只把{subject}换成{new:02d}。{total}注红球都得带29。"
    slots = [i for i in range(1, count + 1) if i != position]
    original = rule("keep_blue", old, [1], slots)
    changed = rule("keep_blue", new, [1, 3], [position])
    shared = rule("keep_red", 29, [4])
    plan = check(text, count, original, changed, shared)
    assert plan
    tickets = solve(plan.spec, CTX, None, seed=25)
    assert [t.blue for t in tickets] == [new if i == position else old for i in range(1, count + 1)]
    assert all(29 in t.reds for t in tickets)
    assert not check(text, count, original, changed)
    assert not check(text, count, original, changed | dict(sources=[3]), shared)
    assert not check(text, count, original, changed | dict(soft=True), shared)
    assert not check(text, count, original | dict(targets=slots[:-1]), changed, shared)
    assert not check(text, count, original | dict(targets=slots[:-1] + [position]),
                     changed | dict(targets=[slots[-1]]), shared)
    assert not check(text + "还要沿用之前的红球。", count, original, changed, shared)
    assert not check(text + "上次推荐的号码也照旧。", count, original, changed, shared)
    assert not check(text + "红球和第1组一样。", count, original, changed, shared)


SINGLE = "帮忙给我一注，红球固定05、19。刚才的19改为24，05照旧。蓝球排除05。"
KEEP = rule("keep_red", 5, [2, 3])
REPLACE = rule("keep_red", 24, [2, 3])
AVOID = rule("avoid_blue", 5, [4])


def test_named_value_in_this_request_has_to_match_a_unique_actual_selection():
    plan = check(SINGLE, 1, KEEP, REPLACE, AVOID)
    assert plan
    ticket, = solve(plan.spec, CTX, None, seed=25)
    assert {5, 24} <= set(ticket.reds) and ticket.blue != 5
    assert not check(SINGLE, 1, KEEP, AVOID)
    assert not check(SINGLE, 1, REPLACE, AVOID)
    assert not check(SINGLE, 1, KEEP, REPLACE, AVOID | dict(kind="avoid_red"))
    assert not check(SINGLE, 1, KEEP, REPLACE | dict(sources=[3]), AVOID)
    for kind in ("keep_red", "avoid_red"):
        assert not check(SINGLE, 1, KEEP, REPLACE, AVOID, rule(kind, 19, [2, 3]))


@pytest.mark.parametrize("bad", [
    SINGLE.replace("刚才的19", "刚才的18"),
    SINGLE.replace("05照旧", "19照旧"),
    SINGLE.replace("05照旧", "06照旧"),
    SINGLE.replace("固定", "排除"),
    SINGLE.replace("固定", "尽量固定"),
    SINGLE.replace("05、19", "05、19、19"),
    SINGLE.replace("刚才的19", "上次的19"),
    SINGLE.replace("刚才的19", "蓝球固定09，刚才的19"),
    SINGLE.replace("帮忙给我一注", "原来那一张"),
    SINGLE + "还有刚才推荐的那注。",
    SINGLE + "看看上次推荐的那注。",
    SINGLE + "和之前一样。",
    SINGLE + "按原方案来。",
    SINGLE + "蓝球参考第二组方案。",
])
def test_unresolved_or_extra_history_is_never_supplied_by_the_proposal(bad):
    assert not check(bad, 1, KEEP, REPLACE, AVOID)


def test_an_old_value_shared_by_both_colours_requires_a_colour():
    text = "做一张，红球固定09和12。刚刚说的12换成15，09保留。蓝球排除09。"
    assert check(text, 1, rule("keep_red", 9, [2]), rule("keep_red", 15, [2, 3]), rule("avoid_blue", 9, [4]))
    ambiguous = text.replace("做一张", "做一张，蓝球固定12")
    facts = Reading(ambiguous).facts(1)
    assert not facts.withdrawn and not facts.local_references
