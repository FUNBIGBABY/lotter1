"""A task ID and the right metric do not authorize arbitrary values."""

import pytest

from app.intent_plan import PlanCheck, checked_plan, compile_plan
from app.plan_quantities import parameters
from app.plan_tasks import edit_scope
from app.plan_workflow import Reading, prepare


@pytest.mark.parametrize("clause,kind,correct,wrong", [
    ("红球和值为100", "sum", [100, 100], [90, 183]),
    ("红球的和值不能小于80", "sum", [80, 183], [60, 183]),
    ("每注红球连号最多两个", "run", [2], [4]),
    ("每注红球不要有三颗挨着", "run", [2], [3]),
    ("红球奇偶比例必须四比二", "odd", [4], [2]),
])
def test_same_patch_with_wrong_quantity_never_reaches_preview(clause, kind, correct, wrong):
    question = f"来两注，蓝球不同，{clause}。"
    for values in (wrong, correct):
        reading = Reading(question)
        planning, need = prepare(question, reading)
        assert not need and planning.checks[0]["values"] == tuple(correct)
        check = PlanCheck(requests=1, reading=reading)
        draft = dict(status="ready", count=2, periods=None, rules=[], use="all")
        assert not compile_plan(draft, question, check, retain_sources=True, planning=planning)
        scope = edit_scope(check, planning)
        assert scope.payload()["tasks"] == [dict(id=2, op="add", check=1)]
        rule = dict(kind=kind, targets=[0], values=values, soft=False, sources=[3])
        check.requests = 2
        merged = scope.merge(dict(status="patch", revision=scope.revision,
                                  edits=[dict(id=2, op="add", rule=rule)]), check)
        if values == wrong:
            assert merged is None and check.missing == (3,)
            continue
        answer = compile_plan(merged, question, check, retain_sources=True, planning=planning)
        assert checked_plan(answer, question, check)
        assert answer.spec.rules[-1].values == correct


@pytest.mark.parametrize("text,kind,expected", [
    ("跨度低于21", "span", (5, 20)),
    ("极差不得高于18", "span", (5, 18)),
    ("和值必须大于95", "sum", (96, 183)),
    ("和值不超过110", "sum", (21, 110)),
    ("大号小号的大小比为2:1", "small", (2,)),
    ("双单比为4比2", "odd", (2,)),
    ("奇偶比为4比3", "odd", ()),
    ("和值为103左右", "sum", ()),
    ("别让和值为100", "sum", ()),
    ("和值为100或者跨度为20", "span", ()),
])
def test_only_unambiguous_numeric_evidence(text, kind, expected):
    assert parameters(text, kind) == expected
