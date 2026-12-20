"""AI21 offline comparison. Synthetic questions and expected meanings are independent of the parser."""
import re
from copy import deepcopy
from dataclasses import replace

import pytest

from app.intent_plan import PlanCheck, checked_plan, compile_plan
from app.plan_workflow import Reading, prepare


def rule(source, target, kind, *values, soft=False):
    return dict(sources=[source], targets=[target], kind=kind, values=list(values), soft=soft)


# Keep the supplied reference set fixed even if a later local reader recognizes
# more clauses. Each case gives the number of leading rules visible as known.
CASES = [
    ("做两注，第一注保留红球14，第二注排除红球14。", 2, None, 2, [
        rule(2, 1, "keep_red", 14),
        rule(3, 2, "avoid_red", 14),
    ]),
    ("来三注，第一注蓝球用09，第二注蓝球用04，第三注蓝球用15。", 3, None, 3, [
        rule(2, 1, "keep_blue", 9),
        rule(3, 2, "keep_blue", 4),
        rule(4, 3, "keep_blue", 15),
    ]),
    ("生成两组，第一组尽量保留红球28，第二组红球排除28，蓝球不同。", 2, None, 3, [
        rule(2, 1, "keep_red", 28, soft=True),
        rule(3, 2, "avoid_red", 28),
        rule(4, 0, "distinct_blue"),
    ]),
    ("给我四注，第一注红球固定19，第四注排除红球19。", 4, None, 2, [
        rule(2, 1, "keep_red", 19),
        rule(3, 4, "avoid_red", 19),
    ]),
    ("三张，第二张蓝球排除07，第三张保留红球07。", 3, None, 2, [
        rule(2, 2, "avoid_blue", 7),
        rule(3, 3, "keep_red", 7),
    ]),
    ("两份，第一份蓝球固定11，第二份蓝球固定12。", 2, None, 2, [
        rule(2, 1, "keep_blue", 11),
        rule(3, 2, "keep_blue", 12),
    ]),
    ("来一张，红号数量按单双对半来。", 1, None, 0, [
        rule(2, 0, "odd", 3),
    ]),
    ("一注，蓝色的挑个偶数就行。", 1, None, 0, [
        rule(2, 0, "blue_odd", 0),
    ]),
    ("两张，蓝号给我全选奇数的。", 2, None, 0, [
        rule(2, 0, "blue_odd", 1),
    ]),
    ("来三组，第一组红色的单双对半。", 3, None, 0, [
        rule(2, 1, "odd", 3),
    ]),
    ("请选择两张，第二张蓝色给我挑个偶数就行。", 2, None, 0, [
        rule(2, 2, "blue_odd", 0),
    ]),
    ("来一注，参考近28期，红球里至少有两颗各出现了五次以上。", 1, 28, 0, [
        rule(3, 0, "frequency", 2, 5),
    ]),
    ("三张，红号里单双对半，蓝球不同。", 3, None, 1, [
        rule(3, 0, "distinct_blue"),
        rule(2, 0, "odd", 3),
    ]),
    ("四份，第二份尽量保留红球12。所有份的红号里单双请各占一半。", 4, None, 1, [
        rule(2, 2, "keep_red", 12, soft=True),
        rule(3, 0, "odd", 3),
    ]),
    ("三注，第一注红球固定23。每注蓝号给我全选奇数的。", 3, None, 1, [
        rule(2, 1, "keep_red", 23),
        rule(3, 0, "blue_odd", 1),
    ]),
    ("三张，第一张红球排除03，第二张的红号中单双对半。", 3, None, 1, [
        rule(2, 1, "avoid_red", 3),
        rule(3, 2, "odd", 3),
    ]),
    ("要三份，第一份蓝球排除13，第三份的红色球单双要各一半。", 3, None, 1, [
        rule(2, 1, "avoid_blue", 13),
        rule(3, 3, "odd", 3),
    ]),
    ("三份，第一份红球固定06，第三份的蓝色球选个单数的就行。", 3, None, 1, [
        rule(2, 1, "keep_red", 6),
        rule(3, 3, "blue_odd", 1),
    ]),
]


def variants(count, periods, known, rules):
    full = dict(status="ready", count=count, periods=periods, rules=rules)
    refs = full | dict(use="all" if known else [], rules=rules[known:])
    short = {k: v for k, v in refs.items() if k != "rules"}
    yield "standard", full
    yield "standard", refs
    if known == len(rules):
        yield "equivalent", short
    elif not known:
        yield "equivalent", full | dict(use="all")

    # Vary one numbered requirement. Prefer an explicit position to a shared rule.
    index = next((i for i, r in enumerate(rules) if r["targets"][0]), None)
    if index is None:
        index = next(i for i, r in enumerate(rules) if r["values"])
    item = rules[index]
    target, source = item["targets"][0], item["sources"][0]
    scalar = item | dict(sources=source)

    def change(replacement):
        return full | dict(rules=rules[:index] + [replacement] + rules[index + 1:])

    yield "equivalent", change(scalar)
    if target:
        yield "equivalent", change(item | dict(targets=target))
        yield "equivalent", change(scalar | dict(targets=target))

    for key in ("soft", "targets", "sources"):
        yield "invalid", change({k: v for k, v in item.items() if k != key})
    yield "invalid", full | dict(rules=[], use=[])
    yield "invalid", {k: v for k, v in full.items() if k != "count"}
    yield "invalid", refs | dict(tool_calls=[])
    for extra in (dict(action="execute"), dict(sources=True), dict(sources=float(source)), dict(targets=str(target))):
        yield "invalid", change(item | extra)
    for reference in (0, 40):
        yield "invalid", full | dict(use=[reference])
    if known:
        yield "invalid", refs | dict(use=[1, 1])
        if known < len(rules):
            yield "invalid", short
    else:
        yield "invalid", refs | dict(rules=[], use="all")
        yield "invalid", full | dict(use=[1])

    shifted = 1 + target % count if target else count + 1
    value, *rest = item["values"]
    wrong = 1 - value if item["kind"] == "blue_odd" else value + 1
    for extra in (dict(sources=[1]), dict(targets=[shifted]), dict(soft=not item["soft"]), dict(values=[wrong, *rest])):
        yield "semantic", change(item | extra)
    if len(rules) > 1:
        yield "semantic", full | dict(rules=rules[:-1])
    if known == len(rules):
        action, color = item["kind"].split("_")
        opposite = "avoid" if action == "keep" else "keep"
        yield "semantic", change(item | dict(kind=f"{opposite}_{color}"))

    # An equivalent representation must never conceal an independent error.
    yield "guard", change({k: v for k, v in scalar.items() if k != "soft"})
    yield "guard", change(scalar | dict(soft=not item["soft"]))
    yield "guard", change(scalar | dict(execute=True))
    if target:
        yield "guard", change(scalar | dict(targets=shifted))
    if known == len(rules):
        yield "guard", short | dict(count=1)
        yield "guard", short | dict(candidate=None)
    elif not known:
        yield "guard", change(item | dict(soft=not item["soft"])) | dict(use="all")


@pytest.mark.parametrize("question,count,periods,known,rules", CASES)
def test_proposals_preserve_all_meaning_or_stop(question, count, periods, known, rules):
    reading = Reading(question)
    plan, need = prepare(question, reading)
    assert plan and need is None and (plan.count, plan.periods) == (count, periods)
    plan = replace(plan, known=tuple(rules[:known]))
    clauses = re.split("[，。]", question)
    expected = sorted((r["targets"][0], r["kind"], r["values"], r["soft"], clauses[r["sources"][0] - 1])
                      for r in rules)
    for group, example in variants(count, periods, known, rules):
        raw = deepcopy(example)
        check = PlanCheck(reading=reading, requests=1, include_gaps=True)
        proposal = compile_plan(raw, question, check, planning=plan, retain_sources=True)
        assert raw == example
        result = checked_plan(proposal, question, check) if proposal else None
        if group in ("standard", "equivalent"):
            assert result and result.status == "ready" and result.spec, (group, example, check.stage)
            actual = sorted((r.target, r.kind, r.values, r.soft, quote)
                            for r, quote in zip(result.spec.rules, result.evidence, strict=True))
            assert (result.spec.count, result.periods, actual) == (count, periods, expected)
        else:
            assert not result or result.status != "ready", (group, example)
