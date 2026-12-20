"""AI19: distinguish a clause's colour, recipient, action and values."""

import pytest

from app.intent_plan import PlanCheck, checked_plan, compile_plan
from app.plan_workflow import Reading, prepare


def reviewed(text):
    reading = Reading(text)
    planning, need = prepare(text, reading)
    assert not need and planning.known
    proposal = dict(status="ready", count=planning.count, periods=None, use="all", rules=[])
    check = PlanCheck(reading=reading)
    plan = compile_plan(proposal, text, check, planning=planning)
    assert plan and plan.status == "ready"
    assert checked_plan(plan, text, check)
    return plan


@pytest.mark.parametrize("topic", ["先说蓝球", "至于蓝号", "关于蓝色"])
def test_pool_and_its_exclusion_are_different_operations_on_the_same_set(topic):
    text = f"做四张，四张的和值得落在92到112。{topic}，头两张在03和14里挑，后两张这两个都别用。"
    plan = reviewed(text)
    common, a, b, c, d = plan.spec.rules
    assert (common.kind, common.values, common.target) == ("sum", [92, 112], 0)
    assert [(r.kind, r.target) for r in [a, b, c, d]] == [
        ("keep_blue", 1), ("keep_blue", 2), ("avoid_blue", 3), ("avoid_blue", 4)]
    assert all(r.values == [3, 14] for r in [a, b, c, d])
    assert topic in plan.evidence[-1] and "03和14" in plan.evidence[-1]
    for change in [dict(kind="keep_blue"), dict(values=[3]), dict(target=1), dict(soft=True)]:
        wrong = plan.model_copy(deep=True)
        wrong.spec.rules[-1] = d.model_copy(update=change)
        assert not checked_plan(wrong, text, PlanCheck(reading=Reading(text)))


@pytest.mark.parametrize(("first", "second"), [("第一", 2), ("第二", 1)])
def test_other_means_the_unique_remaining_ticket(first, second):
    text = f"先挑两份，蓝球{first}份固定用08，另一份不能是08。每份红色都选四个奇数，尽量让红球里有个17。"
    first_ball, other, partition, wish = reviewed(text).spec.rules
    assert first_ball.kind == "keep_blue" and first_ball.target == 3 - second
    assert other.kind == "avoid_blue" and other.target == second
    assert first_ball.values == other.values == [8]
    assert partition.target == 0 and partition.kind == "odd" and partition.values == [4]
    assert wish.target == 0 and wish.kind == "keep_red" and wish.soft


def test_another_is_not_all_of_multiple_remaining_tickets():
    planning, _ = prepare("三张，第一张蓝球用09，另一张不能是09。")
    assert not planning or not any(r["kind"] == "avoid_blue" for r in planning.known)


def test_another_without_a_position_does_not_break_a_free_order_pool():
    text = "两注，蓝球不分先后，一注用03，另一注用12。"
    reading = Reading(text)
    planning, _ = prepare(text, reading)
    shared = dict(targets=[0], soft=False, sources=[2, 3, 4])
    rules = [dict(kind="keep_blue", values=[3, 12], **shared), dict(kind="distinct_blue", values=[], **shared)]
    proposal = dict(status="ready", count=2, periods=None, rules=rules)
    result = compile_plan(proposal, text, PlanCheck(reading=reading), planning=planning)
    assert result and result.status == "ready"


def test_cross_colour_reference_requires_the_whole_adjacent_group():
    text = "三组，首尾两组的蓝球用04，中间那组定为12，三组的红球一律不要这两个数字。"
    plan = reviewed(text)
    a, b, c, last = plan.spec.rules
    assert [a.target, b.target, c.target] == [1, 3, 2]
    assert last.kind == "avoid_red" and last.target == 0 and last.values == [4, 12]
    assert "04" in plan.evidence[-1] and "12" in plan.evidence[-1]
    for change in [dict(kind="keep_red"), dict(target=2), dict(values=[12])]:
        wrong = plan.model_copy(deep=True)
        wrong.spec.rules[-1] = last.model_copy(update=change)
        assert not checked_plan(wrong, text, PlanCheck(reading=Reading(text)))


@pytest.mark.parametrize("sources", [
    "第一组蓝球04，第二组红球12，",                  # mixed origins
    "第一组蓝球04，第二组蓝球12，第三组蓝球08，",  # multiple subsets
    "第一组蓝球04，第二组蓝球04，",                  # only one unique number
    "第一组蓝球04，顺便也参考蓝色11，第二组蓝球12，",
    "第一组蓝球04，第二组蓝球12。",
])
def test_a_dangling_reference_cannot_certify_guessed_numbers(sources):
    text = "三组，" + sources + "三组的红球一律不用这两个数字。"
    planning, _ = prepare(text)
    assert not planning or not any(r["kind"] == "avoid_red" for r in planning.known)


@pytest.mark.parametrize(("label", "odd"), [("双数里任选一个", 0), ("奇数中任意一个", 1), ("偶数", 0)])
def test_a_new_topic_starts_new_ticket_bindings_for_parity_and_fixed_values(label, odd):
    text = f"来两份。第一份红球固定16，第二份固定21。至于蓝色，第一份选{label}，第二份固定06。"
    plan = reviewed(text)
    assert [(r.kind, r.target, r.values) for r in plan.spec.rules] == [
        ("keep_red", 1, [16]), ("keep_red", 2, [21]), ("blue_odd", 1, [odd]), ("keep_blue", 2, [6])]
    assert all("至于蓝色" in q for q in plan.evidence[2:])
    for modified in [text.replace("蓝色", "红球"), text.replace("蓝色，", "蓝色。")]:
        planning, _ = prepare(modified)
        assert not any(r["kind"] == "blue_odd" for r in planning.known)
