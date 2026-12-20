"""AI22. Interpreted requirements must be supported by the linked original clauses."""
import json
from itertools import permutations

import pytest

from app.intent_plan import PlanCheck, checked_plan, compile_plan
from app.plan_workflow import Reading, prepare
from tests.test_conversations import body
from tests.test_deepseek_trial import anyio_backend, offline
from tests.test_plan_http import INPUT, PLAN, patch_replies, site


def rule(kind, values, *sources, targets=(0,), soft=False):
    return dict(kind=kind, values=values, sources=list(sources), targets=list(targets), soft=soft)


def check(text, count, *rules, periods=None):
    reading = Reading(text)
    planning, need = prepare(text, reading)
    stage = PlanCheck(reading=reading, need=need, requests=1, include_gaps=True)
    proposal = dict(status="ready", rules=list(rules), count=count, periods=periods)
    result = compile_plan(proposal, text, stage, planning=planning, retain_sources=True)
    if result and result.status == "ready":
        assert checked_plan(result, text, PlanCheck(reading=Reading(text))) == result
        return result


@pytest.mark.parametrize("colour,kind", [("红球", "keep_red"), ("蓝球", "keep_blue")])
@pytest.mark.parametrize("count,changed", [(2, 1), (3, 2), (4, 4), (5, 3)])
def test_implicit_revision_preserves_every_other_binding(colour, kind, count, changed):
    text = f"来{count}份，每份{colour}都固定13。等等，第{changed}份换成08。"
    rest = [i for i in range(1, count + 1) if i != changed]
    original = rule(kind, [13], 2, targets=rest)
    update = rule(kind, [8], 2, 4, targets=[changed])
    result = check(text, count, original, update)
    assert result and "固定13" in result.evidence[-1]
    assert not check(text, count, original, update | dict(sources=[4]))
    assert not check(text, count, original | dict(targets=[0]), update)
    assert not check(text, count, update)
    assert not check(text, count, original, update | dict(soft=True))
    assert not check(text, count, original, update | dict(kind="keep_blue" if kind == "keep_red" else "keep_red"))


def test_amendment_of_one_named_value_can_be_split_but_never_restored():
    text = "来一份，红球保留12和20。之前提到的12填错了，把它改为09。"
    first, last = rule("keep_red", [20], 2), rule("keep_red", [9], 2, 3, 4)
    assert check(text, 1, first, last)
    assert check(text, 1, last | dict(values=[9, 20]))
    for bad in ([9], [12, 20], [9, 12, 20]):
        assert not check(text, 1, last | dict(values=bad))
    for change in ("13填错了", "12还是要", "12也许错了"):
        assert not check(text.replace("12填错了", change), 1, first, last)


@pytest.mark.parametrize("ending", ["不强求", "满足不了也可以", "这条不是硬性要求"])
def test_postposed_preference_is_local_and_requires_its_own_source(ending):
    text = f"配两组，红号固定17，蓝号排除03，{ending}。"
    red, blue = rule("keep_red", [17], 2), rule("avoid_blue", [3], 3, 4, soft=True)
    result = check(text, 2, red, blue)
    assert result and ending in result.evidence[-1]
    assert not check(text, 2, red, blue | dict(soft=False))
    assert not check(text, 2, red, blue | dict(sources=[3]))
    assert not check(text, 2, red | dict(soft=True), blue)


@pytest.mark.parametrize("verb,kind", [("也要", "keep_red"), ("别留", "avoid_red")])
def test_one_reference_can_reuse_values_but_not_action_or_strength(verb, kind):
    text = f"做三注，前两注红球固定04和19，第三注{verb}这两颗红球，做不到也行。"
    a = rule("keep_red", [4, 19], 2, targets=(1, 2))
    b = rule(kind, [4, 19], 2, 3, 4, targets=(3,), soft=True)
    assert check(text, 3, a, b)
    for mutation in (dict(values=[4]), dict(soft=False), dict(targets=[1]), dict(sources=[2, 4]),
                     dict(kind="avoid_red" if kind == "keep_red" else "keep_red")):
        assert not check(text, 3, a, b | mutation)


@pytest.mark.parametrize("total", ["", "帮忙挑三注，"])
def test_batch_order_is_not_a_retraction(total):
    text = total + "先配一注蓝球用13，接下来两注蓝球换成07。"
    i = 2 if total else 1
    first = rule("keep_blue", [13], i, targets=(1,))
    rest = rule("keep_blue", [7], i, i + 1, targets=(2, 3))
    assert check(text, 3, first, rest)
    assert not check(text, 3, first, rest | dict(targets=[0]))
    assert not check(text, 3, first | dict(targets=[2]), rest | dict(targets=[1, 3]))
    assert prepare(text + "合计四注。")[1] == "count"


def test_group_size_does_not_count_per_pair_limits_as_the_batch_total():
    text = "四注，任意两注最多重复一个红球。先来两注蓝球05，再来两注蓝球07。"
    assert prepare(text)[0].count == 4


@pytest.mark.parametrize("order", list(permutations(["头区两颗", "中区一颗", "末区三颗"])))
def test_distribution_parameters_are_bound_by_region_not_order(order):
    text = "想要一张，按红球三个区来，" + "，".join(order)
    regions = rule("zones", [2, 1, 3], 2, 3, 4, 5)
    assert check(text, 1, regions)
    assert not check(text, 1, regions | dict(values=[1, 2, 3]))
    assert not check(text, 1, regions | dict(sources=[2, 5]))


@pytest.mark.parametrize("label", ["各用一次", "，每个用一次"])
def test_unordered_pool_must_remain_interchangeable_and_used_once(label):
    text = f"来两张，蓝球02和14{label}，顺序随意。"
    pool = rule("keep_blue", [2, 14], 2)
    distinct = rule("distinct_blue", [], 2, 3)
    assert check(text, 2, pool, distinct)
    assert not check(text, 2, pool)
    assert not check(text, 2, pool | dict(values=[2]), distinct)
    assert not check(text, 2, rule("keep_blue", [2], 2, targets=[1]),
                     rule("keep_blue", [14], 2, targets=[2]), distinct)
    assert prepare(text.replace("顺序随意", "顺序等我确认"))[1] == "subject"


def test_mixed_verbs_bind_to_each_number_even_in_a_single_clause():
    text = "来两注，每注红球要有05也要排除07。"
    keep, avoid = rule("keep_red", [5], 2), rule("avoid_red", [7], 2)
    assert check(text, 2, keep, avoid)
    assert not check(text, 2, keep | dict(values=[7]), avoid | dict(values=[5]))
    assert not check(text, 2, keep | dict(values=[5, 7]))


def test_a_later_edit_selects_the_unique_earlier_group_by_scope():
    text = "四份，前两份蓝球用03，后两份蓝球用13。第二份改成10。"
    rest = rule("keep_blue", [3], 2, 4, targets=(1,))
    other = rule("keep_blue", [13], 3, targets=(3, 4))
    update = rule("keep_blue", [10], 2, 4, targets=(2,))
    assert check(text, 4, rest, other, update)
    assert not check(text, 4, rest, other, update | dict(sources=[3, 4]))
    assert not check(text, 4, rest, other | dict(values=[10]), update)
    assert not check(text, 4, rest, update)


def test_a_wide_quote_cannot_override_verified_surviving_slots():
    text = "三张，所有张的蓝球都固定06，第三张改成12。"
    rest = rule("keep_blue", [6], 2, 3, targets=(1, 2))
    last = rule("keep_blue", [12], 2, 3, targets=(3,))
    assert check(text, 3, rest, last)
    assert not check(text, 3, rest | dict(targets=[2, 3]), last)


def test_explicit_opposites_require_the_same_ball_target_and_strength():
    base = "做两张，第一张红球保留19，"
    for tail, need in [
        ("第一张的红球请帮忙避开19", "conflict"),
        ("第二张的红球请帮忙避开19", None),
        ("第一张的红球请尽量避开19", None),
        ("第一张的红球请帮忙避开23", None),
    ]:
        text = base + tail
        assert prepare(text, Reading(text))[1] == need


def test_direct_replacement_does_not_erase_other_members_of_the_set():
    text = "来一注，红球保留21和13，把13换成03。"
    assert check(text, 1, rule("keep_red", [21, 3], 2, 3))
    for bad in ([3], [3, 13], [13, 21, 3]):
        assert not check(text, 1, rule("keep_red", bad, 2, 3))


@pytest.mark.parametrize("old", ["都先用", "先都用", "均先定", "先固定"])
def test_amendment_links_do_not_propagate_to_the_next_independent_rule(old):
    text = f"配一张，红球{old}04和23，把其中的23改为29，蓝球保留04。"
    reds = rule("keep_red", [4, 29], 2, 3)
    blue = rule("keep_blue", [4], 4)
    result = check(text, 1, reds, blue)
    assert result and result.evidence[-1] == "蓝球保留04"
    assert not check(text, 1, reds, blue | dict(sources=[2]))


@pytest.mark.parametrize("kind,colour", [("keep_blue", "蓝号"), ("keep_red", "红号")])
def test_an_intervening_group_inherits_colour_but_not_the_later_edit(kind, colour):
    text = f"四套，前两套{colour}选15，后两套用07，第一套改成09。"
    rest = rule(kind, [15], 2, targets=(2,))
    other = rule(kind, [7], 2, 3, targets=(3, 4))
    change = rule(kind, [9], 2, 4, targets=(1,))
    assert check(text, 4, rest, other, change)
    opposite = "keep_red" if kind == "keep_blue" else "keep_blue"
    assert not check(text, 4, rest, other | dict(kind=opposite), change)


@pytest.mark.parametrize("values", list(permutations([1, 2, 3])))
def test_an_ordered_sequence_of_quantities_is_not_an_unconstrained_label(values):
    text = "做一张，红球按三个区从小到大，分别选" + "、".join(f"{n}颗" for n in values) + "。"
    assert check(text, 1, rule("zones", list(values), 2, 3))
    assert not check(text, 1, rule("zones", list(reversed(values)), 2, 3))


@pytest.mark.parametrize("values", [[7, 6, 7], [12, 3, 10]])
def test_blue_sequence_does_not_create_shared_numbers(values):
    text = "三套，蓝球依次选" + "、".join(str(n) for n in values) + "。每套红球保留22。"
    blue = [rule("keep_blue", [v], 2, targets=(i,)) for i, v in enumerate(values, 1)]
    red = rule("keep_red", [22], 3)
    assert check(text, 3, *blue, red)
    assert not check(text, 3, rule("keep_blue", sorted(set(values)), 2), red)
    assert not check(text, 3, *blue)


@pytest.mark.parametrize("fragment,kind,values,other", [
    ("红号六个里面我想要四个单数", "odd", [4], [2]),
    ("六颗红球里我想有两颗大号", "small", [4], [2]),
    ("红号千万不要保留24", "avoid_red", [24], [25]),
    ("红球里26一定要带上", "keep_red", [26], [24]),
])
def test_role_of_the_amount_and_nested_polarity(fragment, kind, values, other):
    text = f"配一注，{fragment}。"
    assert check(text, 1, rule(kind, values, 2))
    assert not check(text, 1, rule(kind, other, 2))
    if kind.endswith("_red"):
        assert not check(text, 1, rule("keep_red" if kind == "avoid_red" else "avoid_red", values, 2))


@pytest.mark.anyio
async def test_linked_evidence_is_rechecked_on_correction_without_exposing_a_failed_proposal(site, offline):
    text = "来两注，第一注红球选08，第二注也要这个号，做不到也可以。"
    accept = rule("keep_red", [8], 2, 3, 4, targets=(2,), soft=True)
    proposal = dict(status="ready", count=2, periods=None, use="all")
    offline.side_effect = patch_replies(proposal | dict(rules=[accept | dict(soft=False)]),
                                        dict(id=2, op="replace", rule=accept))
    response = await site.http.post(PLAN, json=INPUT | dict(message=text, include_workflow=True,
                                    include_review=True, include_gaps=True, repair_consent=True))
    result = body(response)
    assert result["status"] == "ready" and result["requests"] == offline.call_count == 2
    assert [(r["target"], r["soft"]) for r in result["spec"]["rules"]] == [(1, False), (2, True)]
    assert not result["review"]["complete"] and len(result["review"]["facts"]) == 1
    assert result["evidence"][-1] == "第一注红球选08，第二注也要这个号，做不到也可以"
    prompts = [json.loads(c.args[0].content)["messages"] for c in offline.call_args_list]
    one, two = [json.loads(m[1]["content"]) for m in prompts]
    hint, = one["planning"]["checks"]
    assert hint["antecedent"] == 2 and hint["source"] == 3 and hint["linked"] == [4]
    assert two["feedback"]["recheck"] == [hint]
    assert "rules" not in two["feedback"]
