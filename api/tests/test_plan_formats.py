"""AI21. Independent wire examples and synthetic HTTP receipts only."""
import json
from copy import deepcopy
from dataclasses import replace

import pytest

from app.intent_plan import PlanCheck, _normalize_proposal, checked_plan, compile_plan, review_prompt
from app.plan_workflow import Reading, prepare
from tests.test_conversations import body, error
from tests.test_deepseek_trial import anyio_backend, offline
from tests.test_plan_http import INPUT, PLAN, patch_replies, reply, site

KNOWN = "来两注，蓝球不同。"
EMPTY = "来一注，红色球中单数和双数各占一半。"
MIXED = "来两注，蓝球不同，红的奇偶各占半壁江山。"
SHORT = dict(status="ready", count=2, periods=None, use="all")
PARITY = dict(kind="odd", values=[3], targets=0, sources=3, soft=False)
ASK = INPUT | dict(message=KNOWN, include_workflow=True, include_review=True, include_gaps=True,
                   include_failure=True, repair_consent=True)


def translate(q, raw):
    reading = Reading(q)
    plan, need = prepare(q, reading)
    assert plan and not need
    check = PlanCheck(reading=reading, requests=1)
    result = compile_plan(raw, q, check, planning=plan)
    if result:
        assert checked_plan(result, q, check) == result
    return result, check


@pytest.mark.parametrize("q,expected", [(KNOWN, {"use"}), (EMPTY, {"rules"}), (MIXED, {"rules", "use"})])
def test_only_the_applicable_ready_example_is_shown(q, expected):
    reading = Reading(q)
    plan, _ = prepare(q, reading)
    prompt = review_prompt(plan, reading)
    prefix = '{"status":"ready"'
    assert prompt.count(prefix) == 1
    example, _ = json.JSONDecoder().raw_decode(prompt[prompt.index(prefix):])
    assert set(example) == expected | {"count", "status", "periods"}
    if not plan.known:
        assert '"use"' not in prompt
    if plan.checks:
        # Trimming optional hints never upgrades partial local understanding.
        assert '"rules"' in review_prompt(replace(plan, checks=()), reading).split('{"status":"clarify"')[0]


@pytest.mark.parametrize("q,raw", [
    (KNOWN, SHORT), (KNOWN, SHORT | dict(use=[1])),
    (EMPTY, SHORT | dict(count=1, rules=[PARITY | dict(sources=2)])),
    (MIXED, SHORT | dict(rules=[PARITY])),
])
def test_shorthand_is_pure_idempotent_and_still_uses_the_full_validation(q, raw):
    reading = Reading(q)
    plan, _ = prepare(q, reading)
    before = deepcopy(raw)
    normalized = _normalize_proposal(raw, plan, reading)
    assert _normalize_proposal(normalized, plan, reading) == normalized
    assert raw == before
    assert normalized["use"] == ([1] if q != EMPTY else [])
    assert normalized["rules"] == ([] if q == KNOWN else [PARITY | dict(targets=[0], sources=[2 if q == EMPTY else 3])])
    actual, _ = translate(q, raw)
    assert actual and actual.status == "ready" and actual == translate(q, normalized)[0]
    assert [(r.kind, r.values, r.soft, r.target) for r in actual.spec.rules] == (
        ([("distinct_blue", [], False, 0)] if q != EMPTY else []) +
        ([("odd", [3], False, 0)] if q != KNOWN else []))
    assert all(quote in q for quote in actual.evidence)


@pytest.mark.parametrize("change", [
    dict(soft=None), dict(soft=True), dict(values=[2]), dict(values=3), dict(sources=2), dict(sources="3"),
    dict(sources=True), dict(targets=True), dict(targets=1), dict(targets=0.0), dict(targets="0"),
    dict(targets=[]), dict(sources=[]), dict(action="do not accept"),
])
def test_scalar_wrapping_never_supplies_missing_meaning_or_skips_scope(change):
    assert translate(MIXED, SHORT | dict(rules=[PARITY | change]))[0] is None


@pytest.mark.parametrize("bad", [
    SHORT | dict(rules=None), SHORT | dict(periods=20), SHORT | dict(count=1), SHORT | dict(use=[]),
    SHORT | dict(use=[1, 1]), SHORT | dict(use=[True]), SHORT | dict(use=["1"]), SHORT | dict(need="ball"),
    SHORT | dict(action="solve"), SHORT | dict(status="clarify"), SHORT | dict(status="unsupported"),
    {k: v for k, v in SHORT.items() if k != "periods"}, {k: v for k, v in SHORT.items() if k != "count"},
])
def test_short_form_never_fabricates_missing_values_or_authority(bad):
    assert translate(KNOWN, bad)[0] is None


def test_short_form_requires_full_known_set_for_this_reading():
    q = "做两注，蓝球不同，第一注保留红球06。"
    reading = Reading(q)
    plan, _ = prepare(q, reading)
    assert len(plan.known) == 2
    assert translate(q, SHORT | dict(use=[2, 1]))[0]
    for altered in (replace(plan, known=plan.known[:1]), replace(plan, known=())):
        assert compile_plan(SHORT, q, PlanCheck(reading=reading), planning=altered) is None
    for invalid in (SHORT | dict(use=[1]), SHORT | dict(use=[2])):
        assert translate(q, invalid)[0] is None
    assert compile_plan(SHORT, q, PlanCheck(), planning=plan) is None
    assert compile_plan(SHORT, q, PlanCheck(reading=reading)) is None
    assert translate(EMPTY, SHORT | dict(count=1, rules=[]))[0] is None
    assert translate(MIXED, SHORT)[0] is None


@pytest.mark.anyio
@pytest.mark.parametrize("extra", [dict(include_failure=1), dict(include_failure=None),
                                    dict(include_gaps=False), dict(failure="verification")])
async def test_failure_receipt_is_a_strict_opt_in(site, offline, extra):
    error(await site.http.post(PLAN, json=ASK | extra), 422, "INVALID_QUERY")
    offline.assert_not_called()


@pytest.mark.anyio
@pytest.mark.parametrize("opt_in", [True, False])
async def test_undeclared_action_never_corrects_or_leaks_into_reports(site, offline, opt_in):
    private = "untrusted-provider-field"
    offline.side_effect = [reply(SHORT | {private: "never-display"})]
    request = ASK if opt_in else {k: v for k, v in ASK.items() if k != "include_failure"}
    result = body(await site.http.post(PLAN, json=request))
    assert result["status"] == "clarify" and result["review"] is result["spec"] is None
    assert result["requests"] == offline.call_count == 1 and result["repair_reason"] == "schema"
    if opt_in:
        assert result["failure"] == "format" and result["workflow"] == dict(steps=[], need="conditions")
    else:
        assert "failure" not in result
    report = site.report.snapshot()
    metrics = report["plan_process"]
    assert metrics["first.field.extra_field"] == metrics["ineligible"] == metrics["skip.invalid"] == 1
    assert metrics["result.format"] == 1
    for value in (private, "never-display", site.key, KNOWN):
        assert value not in str(report) and value not in str(result)
    assert site.budget.snapshot()["failed"] == 1


@pytest.mark.anyio
async def test_only_a_full_reference_can_omit_rules_without_a_second_call(site, offline):
    offline.side_effect = [reply(SHORT)]
    result = body(await site.http.post(PLAN, json=ASK))
    assert result["status"] == "ready" and result["failure"] is result["repair_reason"] is None
    assert result["requests"] == offline.call_count == site.budget.snapshot()["attempts"] == 1
    assert result["review"]["complete"]
    assert site.report.snapshot()["plan_process"] == {"first.ready": 1, "result.ready": 1}


@pytest.mark.anyio
@pytest.mark.parametrize("repair", [False, True])
async def test_omitted_list_with_unresolved_conditions_needs_consent_and_a_complete_second_answer(site, offline, repair):
    offline.side_effect = [reply(SHORT), reply(SHORT | dict(rules=[PARITY]))]
    response = await site.http.post(PLAN, json=ASK | dict(message=MIXED, repair_consent=repair))
    metrics = site.report.snapshot()["plan_process"]
    assert metrics["first.PLAN_SCHEMA"] == metrics["first.field.rules"] == metrics["eligible"] == 1
    if not repair:
        error(response, 502, "INVALID_SUGGESTION")
        assert metrics["skip.consent"] == offline.call_count == 1
        return
    result = body(response)
    assert result["status"] == "ready" and result["requests"] == offline.call_count == 2
    assert result["repair_reason"] == "schema" and result["failure"] is None
    assert [r["kind"] for r in result["spec"]["rules"]] == ["distinct_blue", "odd"]
    assert metrics["second.ready"] == metrics["result.ready"] == 1
    one, two = [json.loads(call.args[0].content)["messages"] for call in offline.call_args_list]
    assert all(len(messages) == 2 for messages in (one, two))
    sent = json.loads(two[1]["content"])
    assert "rules" in sent.pop("feedback")["instruction"]
    assert sent == json.loads(one[1]["content"])
    assert not {"include_failure", "failure", "diagnostics"}.intersection(sent)
    assert site.budget.snapshot()["failed"] == 1


@pytest.mark.anyio
async def test_initial_and_final_problem_are_distinct_and_never_authorize_a_third_call(site, offline):
    malformed = PARITY | dict(soft="private", sources=[3], targets=[0])
    offline.side_effect = patch_replies(SHORT | dict(rules=[]), dict(id=2, op="add", rule=malformed))
    result = body(await site.http.post(PLAN, json=ASK | dict(message=MIXED)))
    assert result["requests"] == offline.call_count == 2
    assert result["repair_reason"] == "evidence" and result["failure"] == "format"
    assert result["status"] == "clarify" and result["spec"] is None and result["gaps"] == []
    metrics = site.report.snapshot()["plan_process"]
    assert metrics["first.PLAN_EVIDENCE"] == metrics["second.field.soft"] == metrics["result.format"] == 1
    assert "private" not in str(metrics) + str(result)


@pytest.mark.anyio
async def test_malformed_reply_does_not_obscure_a_local_user_need(site, offline):
    offline.side_effect = [reply(SHORT | {"unknown": True})]
    result = body(await site.http.post(PLAN, json=ASK | dict(message="选两注，第三注保留红球12。")))
    assert result["requests"] == offline.call_count == 1
    assert result["failure"] is None and result["workflow"]["need"] == "count"
    assert site.report.snapshot()["plan_process"]["skip.user"] == 1


@pytest.mark.anyio
@pytest.mark.parametrize("malformed", [
    SHORT | dict(count={"tool_calls": []}), SHORT | dict(periods={"candidate": {}}),
    SHORT | dict(rules=[PARITY | dict(soft={"tool": "private"})]),
    SHORT | dict(rules=[PARITY | dict(values=[{"action": "private"}])]),
    SHORT | dict(rules=[PARITY | dict(sources=[[3]])]),
])
async def test_nested_payloads_cannot_start_a_paid_correction(site, offline, malformed):
    offline.side_effect = [reply(malformed), reply(SHORT | dict(rules=[PARITY]))]
    result = body(await site.http.post(PLAN, json=ASK | dict(message=MIXED)))
    assert result["requests"] == offline.call_count == site.budget.snapshot()["attempts"] == 1
    assert result["status"] == "clarify" and result["failure"] == "format"
    assert site.report.snapshot()["plan_process"]["skip.invalid"] == 1


@pytest.mark.anyio
@pytest.mark.parametrize("reason", ["limit", "budget"])
async def test_no_correction_if_the_input_or_budget_cannot_fit(site, offline, reason):
    from app.agent_modes import MODES
    if reason == "budget":
        site.budget.day_limit = MODES["smart"].reserve_micro_cny
        q, first = MIXED, SHORT | dict(rules=[])
    else:
        q = MIXED + "啊" * 1550
        first = dict(status="ready", count=2, periods=None, rules=[
            dict(kind="distinct_blue", values=[], targets=[0], sources=[2], soft=False)])
    offline.side_effect = [reply(first)]
    result = body(await site.http.post(PLAN, json=ASK | dict(message=q)))
    assert result["status"] == "clarify" and result["spec"] is None and result["failure"] == reason
    assert result["gaps"] == ["红的奇偶各占半壁江山"]
    assert result["requests"] == offline.call_count == site.budget.snapshot()["attempts"] == 1
    assert site.report.snapshot()["plan_process"]["skip." + reason] == 1
