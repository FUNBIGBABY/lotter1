"""AI23. One revision, bounded operations and whole-plan revalidation."""
import json
from uuid import uuid4

import pytest

from app.intent_plan import PlanCheck, checked_plan, compile_plan
from app.plan_repair import feedback
from app.plan_tasks import edit_scope
from app.plan_workflow import Reading, execution_steps, prepare
from tests.test_conversations import body
from tests.test_deepseek_trial import anyio_backend, offline
from tests.test_plan_http import INPUT, PLAN, reply, site

ASK = INPUT | dict(include_workflow=True, include_review=True, include_gaps=True,
                   include_failure=True, repair_consent=True)
SIMPLE = "做两注，蓝球不同，第一注尽量保留红球06。"
PARTIAL = dict(status="ready", count=2, periods=None, use=[1], rules=[])
ADD = dict(id=2, op="add", use=2)


def row(kind, values, sources, targets=(0,), soft=False):
    return dict(kind=kind, values=values, sources=list(sources), targets=list(targets), soft=soft)


def draft(q=SIMPLE, first=PARTIAL):
    reading = Reading(q)
    planning, need = prepare(q, reading)
    check = PlanCheck(reading=reading, requests=1, include_gaps=True)
    assert planning and not need
    assert compile_plan(first, q, check, retain_sources=True, planning=planning) is None
    assert feedback(q, check, known=planning.known)
    return edit_scope(check, planning), check, planning


def revise(scope, check, planning, *edits):
    check.requests = 2
    raw = scope.merge(dict(status="patch", revision=scope.revision, edits=list(edits)), check)
    if raw is None:
        return None
    q = check.reading.question
    plan = compile_plan(raw, q, check, retain_sources=True, planning=planning)
    return checked_plan(plan, q, check)


@pytest.mark.parametrize("change", [
    dict(id=1), dict(id=3), dict(id=41), dict(id=0), dict(id=-1), dict(id=True), dict(id="2"),
    dict(use=True), dict(use=1), dict(use=3), dict(use=None), dict(op="remove"), dict(op="replace"),
    dict(op="execute"), dict(source=[3]), dict(rule=None), dict(action="save"), dict(count=1),
    dict(periods=20), dict(soft=False), dict(rule=row("keep_red", [6], [3], [1], True)),
])
def test_whitelist_is_per_task_and_field(change):
    scope, check, planning = draft()
    assert scope.payload()["tasks"] == [dict(id=2, op="add", known=2)]
    assert revise(scope, check, planning, ADD | change) is None


@pytest.mark.parametrize("mutation", [
    dict(values=[6, 7]), dict(sources=[2, 3]), dict(targets=[0]), dict(soft=False),
    dict(kind="avoid_red"), dict(kind="keep_blue"), dict(sources=[3, 3]), dict(targets=[1, 1]),
])
def test_matching_a_task_number_cannot_change_its_scope(mutation):
    scope, check, planning = draft()
    assert revise(scope, check, planning, dict(id=2, op="add", rule=planning.known[1] | mutation)) is None


@pytest.mark.parametrize("edits", [[], [ADD, ADD], [ADD, dict(id=1, op="remove")]])
def test_edits_are_atomic(edits):
    scope, check, planning = draft()
    assert not revise(scope, check, planning, *edits)


@pytest.mark.parametrize("ids", [[1, 2], [2, 1], [1]])
def test_swapped_assignments_need_every_replacement_once(ids):
    q = "生成两注，第一注红球保留23，第二注红球排除23，蓝球不重复。"
    swapped = [row("keep_red", [23], [2], [2]), row("avoid_red", [23], [3], [1])]
    scope, check, plan = draft(q, PARTIAL | dict(use=[3], rules=swapped))
    assert scope.payload()["tasks"] == [dict(id=n, op="replace", known=n) for n in (1, 2)]
    result = revise(scope, check, plan, *(dict(id=n, op="replace", use=n) for n in ids))
    if len(ids) == 1:
        assert not result and check.missing == (3,)
        return
    assert [(r.kind, r.target) for r in result.spec.rules] == [("keep_red", 1), ("avoid_red", 2), ("distinct_blue", 0)]
    assert [(t.id, t.state) for t in check.tasks] == [(1, "keep"), (2, "keep"), (3, "keep")]


def test_only_a_provably_extraneous_rule_can_be_withdrawn():
    extra = row("odd", [3], [2])
    scope, check, plan = draft(SIMPLE, PARTIAL | dict(use="all", rules=[extra]))
    assert scope.payload()["tasks"] == [dict(id=3, op="remove")]
    assert "odd" not in str(scope.payload())
    result = revise(scope, check, plan, dict(id=3, op="remove"))
    assert [(r.kind, r.soft) for r in result.spec.rules] == [("distinct_blue", False), ("keep_red", True)]
    # An unexplained fragment stops us certifying a withdrawal.
    q = "做两注，蓝球不同，整体风格想要清爽一些。"
    scope, _, _ = draft(q, PARTIAL | dict(rules=[extra]))
    assert not scope


def test_an_unquoted_ball_is_replaced_from_the_source_without_echoing_the_wrong_value():
    bad = PARTIAL | dict(rules=[row("keep_red", [32], [3], [1], True)])
    scope, check, plan = draft(SIMPLE, bad)
    assert check.stage == "PLAN_BALL" and scope.payload()["tasks"] == [dict(id=2, op="replace", known=2)]
    assert "32" not in str(scope.payload()["tasks"])
    result = revise(scope, check, plan, dict(id=2, op="replace", use=2))
    assert [(r.target, r.values, r.soft) for r in result.spec.rules] == [(0, [], False), (1, [6], True)]


@pytest.mark.parametrize("label", ["三注蓝球都", "蓝球三注都", "每一注蓝球都", "所有的注蓝球都"])
def test_explicit_batch_replaces_an_earlier_owner_before_local_revision(label):
    q = f"来三注，第一注保留红球09，{label}定12，第二注改成11。"
    scope, check, plan = draft(q, PARTIAL | dict(count=3, use=[2, 3]))
    assert plan.known[1:] == (row("keep_blue", [12], [3], [1, 3]), row("keep_blue", [11], [3, 4], [2]))
    result = revise(scope, check, plan, dict(id=1, op="add", use=1))
    assert [(r.target, r.values) for r in result.spec.rules] == [(1, [9]), (1, [12]), (3, [12]), (2, [11])]


def test_an_interpreted_requirement_is_preserved_locally_without_forwarding_the_first_answer():
    q = "来两注，蓝球不同，红色奇偶来个对半分，第一注尽量排除红球09。"
    other = row("odd", [3], [3])
    scope, check, plan = draft(q, PARTIAL | dict(rules=[other]))
    assert [(t.id, t.state) for t in scope.tasks] == [(1, "keep"), (2, "add"), (3, "keep")]
    assert "odd" not in str(scope.payload())
    result = revise(scope, check, plan, ADD)
    assert [(r.kind, r.values) for r in result.spec.rules] == [("distinct_blue", []), ("avoid_red", [9]), ("odd", [3])]


def test_repaired_dependencies_come_from_the_complete_plan():
    q = "帮我选两注，参考最近20期，避开上期，每注至少两个红球出现至少8次，两注蓝球不同。"
    scope, check, plan = draft(q, PARTIAL | dict(periods=20, use=[3]))
    assert [t.dependencies for t in scope.tasks] == [("previous",), ("sample", "frequency"), ()]
    result = revise(scope, check, plan, ADD, dict(id=1, op="add", use=1))
    assert result.periods == 20
    assert execution_steps(result.spec, 20) == ["sample", "previous", "frequency", "solve", "verify"]
    result = revise(*draft(), ADD)
    assert execution_steps(result.spec, None) == ["solve", "verify"]


def test_adding_a_correctly_shaped_condition_cannot_skip_the_combined_conflict_check():
    q = "来两注，蓝球不同，红球里面我想要六个单数，红球必须保留08。"
    scope, check, plan = draft(q, PARTIAL | dict(use="all"))
    assert scope and scope.payload()["tasks"] == [dict(id=3, op="add", check=1)]
    result = revise(scope, check, plan, dict(id=3, op="add", rule=row("odd", [6], [3])))
    assert not result or (not result.spec and result.status == "clarify")
    assert check.need == "conflict"


@pytest.mark.anyio
@pytest.mark.parametrize("mode", ["smart", "deep"])
async def test_revision_replay_between_two_identical_requests_is_rejected(site, offline, mode):
    previous = []

    async def answer(request):
        messages = json.loads(request.content)["messages"]
        sent = json.loads(messages[1]["content"])
        if "feedback" not in sent:
            return reply(PARTIAL)
        scope = sent["feedback"]["patch"]
        assert scope["tasks"] == [dict(id=2, op="add", known=2)]
        previous.append(scope["revision"])
        assert site.key not in str(messages)
        assert "重建完整方案" not in messages[0]["content"]
        return reply(dict(status="patch", revision=previous[0], edits=[ADD]))

    offline.side_effect = answer
    for attempt in range(2):
        result = body(await site.http.post(PLAN, headers={"Idempotency-Key": str(uuid4())},
                                           json=ASK | dict(message=SIMPLE, agent_mode=mode)))
        assert result["requests"] == 2
        if attempt == 0:
            assert result["status"] == "ready" and result["failure"] is None
        else:
            assert result["failure"] == "verification" and result["gaps"] == ["第一注尽量保留红球06"]
            assert result["status"] == "clarify" and result["spec"] is None
        assert not any(revision in str(result) for revision in previous)
    report = site.report.snapshot()
    assert len(set(previous)) == 2 and offline.call_count == 4 and report["plan_process"]["repair.patch"] == 2
    assert not any(revision in str(report) for revision in previous)


@pytest.mark.anyio
@pytest.mark.parametrize("status", ["ready", "clarify", "unsupported"])
async def test_a_full_answer_cannot_bypass_a_scoped_revision_or_trigger_a_third_call(site, offline, status):
    answer = (PARTIAL | dict(use="all") if status == "ready" else
              dict(status=status, count=None, periods=None, rules=[]))
    offline.side_effect = [reply(PARTIAL), reply(answer), reply(PARTIAL)]
    result = body(await site.http.post(PLAN, json=ASK | dict(message=SIMPLE)))
    assert result["status"] in ("clarify", "unsupported") and not result["spec"]
    assert result["requests"] == offline.call_count == 2
    assert result["failure"] == ("format" if status == "ready" else None)


@pytest.mark.anyio
async def test_untrusted_shape_only_allows_a_new_complete_answer(site, offline):
    malformed = PARTIAL | dict(rules=[dict(kind="odd", values=[3])])
    offline.side_effect = [reply(malformed), reply(PARTIAL | dict(use="all"))]
    result = body(await site.http.post(PLAN, json=ASK | dict(message=SIMPLE)))
    second = json.loads(offline.call_args_list[1].args[0].content)["messages"]
    assert "patch" not in json.loads(second[1]["content"])["feedback"]
    assert result["requests"] == 2 and result["status"] == "ready"
    assert site.report.snapshot()["plan_process"]["repair.rebuild"] == 1
