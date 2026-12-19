"""AI15. Synthetic credentials, disposable accounting and MockTransport only."""

import asyncio
import json
import threading
from uuid import uuid4

import httpx
import pytest

from app.agent_modes import MODES
from app.intent_plan import PlanContext
from app.plan_sources import clauses
from app.service import ApiError
from tests.test_conversations import body, error
from tests.test_deepseek_trial import anyio_backend, offline
from tests.test_plan_http import INPUT, PLAN, STOP, reply, site

pytestmark = pytest.mark.anyio
ASK = INPUT | dict(message="给我两注，第一注留红球11，第二注排除红球11，蓝球要互不相同。", repair_consent=True)
KEEP = dict(kind="keep_red", targets=[1], sources=[2], soft=False, values=[11])
EXCLUDE = dict(kind="avoid_red", targets=[2], sources=[3], soft=False, values=[11])
GROUP = dict(kind="distinct_blue", targets=[0], sources=[4], soft=False, values=[])
VALID = dict(status="ready", count=2, periods=None, rules=[KEEP, EXCLUDE, GROUP])
REVERSED = VALID | dict(rules=[KEEP | dict(targets=[2]), EXCLUDE | dict(targets=[1]), GROUP])
CLARIFY = dict(status="clarify", count=None, periods=None, rules=[])
CHARGE = 350 * 2 + 85 * 8


@pytest.mark.parametrize("changes", [
    dict(agent_mode="quick"), dict(repair_consent=1), dict(repair_consent="true"), dict(repair_consent=None),
    dict(requests=1), dict(repair_reason="scope"), dict(correction_after=1), dict(feedback={}), dict(step=2),
    dict(message="请只在本机选号，给我两组"),
])
async def test_only_one_explicit_boolean_can_opt_in(site, offline, changes):
    error(await site.http.post(PLAN, json=ASK | changes), 422, "INVALID_QUERY")
    offline.assert_not_called()


@pytest.mark.parametrize("opt", [{}, {"repair_consent": False}])
async def test_legacy_and_opt_out_never_correct(site, offline, opt):
    msg = {k: v for k, v in ASK.items() if k != "repair_consent"} | opt
    offline.side_effect = [reply(REVERSED), reply(VALID)]
    error(await site.http.post(PLAN, json=msg), 502, "INVALID_SUGGESTION")
    assert offline.call_count == 1
    assert site.budget.snapshot()["failed"] == 1


@pytest.mark.parametrize("first", [VALID, CLARIFY, CLARIFY | dict(status="unsupported")])
async def test_success_and_model_abstentions_are_terminal(site, offline, first):
    offline.side_effect = [reply(first)]
    result = body(await site.http.post(PLAN, json=ASK))
    assert result["requests"] == 1 and result["repair_reason"] is None
    assert result["status"] == first["status"] and offline.call_count == 1


@pytest.mark.parametrize("mode", ["smart", "deep"])
@pytest.mark.parametrize(("bad", "reason"), [
    (REVERSED, "target"), (VALID | dict(periods=9), "scope"),
    (VALID | dict(rules=[KEEP | dict(sources=[8]), EXCLUDE, GROUP]), "evidence"),
    (VALID | dict(rules=[KEEP | dict(values=[7]), EXCLUDE, GROUP]), "ball"),
    (VALID | dict(rules=[KEEP | dict(kind="private-output"), EXCLUDE, GROUP]), "schema"),
])
async def test_new_validation_is_billed_separately_but_bound_to_one_task(site, offline, mode, bad, reason):
    first = reply(bad).json()
    first["choices"][0]["message"]["reasoning_content"] = "never-forward"
    offline.side_effect = [httpx.Response(200, json=first), reply(VALID)]
    request = ASK | dict(agent_mode=mode)
    result = body(await site.http.post(PLAN, json=request))
    assert result["status"] == "ready" and result["repair_reason"] == reason and result["requests"] == 2
    assert [r["target"] for r in result["spec"]["rules"]] == [1, 2, 0]
    assert result["evidence"] == ["第一注留红球11", "第二注排除红球11", "蓝球要互不相同"]
    error(await site.http.post(PLAN, json=request), 409, "REQUEST_COMPLETED")
    assert offline.call_count == 2
    for i, call in enumerate(offline.call_args_list):
        wire = json.loads(call.args[0].content)
        assert not wire.get("tools") and [m["role"] for m in wire["messages"]] == ["system", "user"]
        sent = json.loads(wire["messages"][1]["content"])
        assert sent.pop("clauses") == clauses(ASK["message"])
        if i:
            assert sent["feedback"]["reason"] == reason
            if reason == "target":
                assert sent["feedback"]["explicit_targets"] == {"2": [1], "3": [2]}
            assert set(sent) == {"feedback"}
        else:
            assert not sent
        assert site.key not in str(wire) and "private-output" not in str(wire) and "never-forward" not in str(wire)
    usage = site.budget.snapshot()
    assert usage["attempts"] == 2 and usage["estimated_micro_cny"] == CHARGE * 2
    assert usage["failed"] == usage["success"] == 1 and not usage["held_micro_cny"]
    assert site.report.snapshot()["ledger"]["success"] == 1


@pytest.mark.parametrize("bad", [
    REVERSED, VALID | dict(rules=[KEEP, EXCLUDE]), VALID | dict(rules=[GROUP]),
    VALID | dict(candidate={}), CLARIFY, CLARIFY | dict(status="unsupported"),
])
async def test_second_failure_never_retries_or_exposes_a_partial_plan(site, offline, bad):
    offline.side_effect = [reply(REVERSED), reply(bad), reply(VALID)]
    result = body(await site.http.post(PLAN, json=ASK))
    assert result["requests"] == offline.call_count == 2 and result["repair_reason"] == "target"
    assert result["status"] in ("clarify", "unsupported")
    assert result["spec"] is result["periods"] is None and not result["evidence"]


async def test_conflicting_hard_requirements_need_the_user_not_a_second_guess(site, offline):
    msg = ASK | dict(message="两注，每注保留红球11，第二注排除红球11。")
    offline.side_effect = [reply(VALID | dict(rules=[KEEP | dict(targets=[0]), EXCLUDE]))]
    result = body(await site.http.post(PLAN, json=msg))
    assert result["status"] == "clarify" and result["repair_reason"] == "conflict"
    assert result["requests"] == offline.call_count == 1 and not result["spec"]


@pytest.mark.parametrize("extra", [dict(answer="do not echo"), dict(tool_calls=[]), dict(candidate={})])
async def test_no_attempt_to_correct_injected_actions(site, offline, extra):
    offline.side_effect = [reply(REVERSED | extra)]
    result = body(await site.http.post(PLAN, json=ASK))
    assert result["status"] == "clarify" and result["requests"] == offline.call_count == 1
    assert not result["spec"] and "do not echo" not in str(result)


@pytest.mark.parametrize("after_first", [False, True])
async def test_uncertain_receipt_stays_held_and_is_never_replayed(site, offline, after_first):
    offline.side_effect = ([reply(REVERSED)] if after_first else []) + [httpx.ReadTimeout("sensitive")]
    error(await site.http.post(PLAN, json=ASK), 504, "ASSISTANT_TIMEOUT")
    error(await site.http.post(PLAN, json=ASK), 409, "REQUEST_UNCERTAIN")
    usage = site.budget.snapshot()
    assert usage["attempts"] == offline.call_count == 1 + after_first and usage["pending"] == 1
    assert usage["held_micro_cny"] == MODES["smart"].reserve_micro_cny
    assert usage["estimated_micro_cny"] == CHARGE * after_first


async def test_budget_can_change_between_calls(site, offline):
    async def reduce_limit(request):
        site.budget.day_limit = MODES["smart"].reserve_micro_cny
        return reply(REVERSED)

    offline.side_effect = reduce_limit
    result = body(await site.http.post(PLAN, json=ASK))
    assert result["requests"] == offline.call_count == 1 and result["status"] == "clarify"
    assert site.budget.snapshot()["estimated_micro_cny"] == CHARGE


async def test_stopping_during_second_reservation_keeps_only_first_charge(site, offline):
    loop = asyncio.get_running_loop()
    held, resume = asyncio.Event(), threading.Event()
    reserve = site.budget.reserve

    def pending(**kwargs):
        ticket = reserve(**kwargs)
        if kwargs["step"] == 2:
            loop.call_soon_threadsafe(held.set)
            assert resume.wait(10)
        return ticket

    site.budget.reserve = pending
    offline.side_effect = [reply(REVERSED), reply(VALID)]
    task = asyncio.create_task(site.http.post(PLAN, json=ASK))
    try:
        await asyncio.wait_for(held.wait(), 5)
        assert site.budget.snapshot()["held_micro_cny"] == MODES["smart"].reserve_micro_cny
        assert body(await site.http.post(STOP))["accepted"]
    finally:
        resume.set()
    error(await task, 409, "REQUEST_STOPPED")
    usage = site.budget.snapshot()
    assert usage["attempts"] == offline.call_count == 1
    assert usage["estimated_micro_cny"] == CHARGE and not usage["pending"]


async def test_measurement_feedback_does_not_reuse_a_bad_answer(site, offline):
    msg = ASK | dict(message="做两注，蓝球依次是06和12。")
    bad = VALID | dict(rules=[dict(kind="blue_odd", values=[0], targets=[0], sources=[2], soft=False)])
    good = VALID | dict(rules=[dict(kind="keep_blue", values=[n], targets=[i], sources=[2], soft=False)
                               for i, n in enumerate((6, 12), 1)])
    offline.side_effect = [reply(bad), reply(good)]
    result = body(await site.http.post(PLAN, json=msg))
    assert result["repair_reason"] == "measure" and result["status"] == "ready"
    assert result["requests"] == offline.call_count == 2


async def test_second_context_cannot_make_unauthorized_step_from_quick_mode(site, offline):
    ctx = PlanContext(INPUT["message"], "quick", str(uuid4()), repair_consent=True)
    with pytest.raises(ApiError) as caught:
        await site.runtime.generate(ctx)
    assert caught.value.problem.code == "INPUT_LIMIT"
    offline.assert_not_called()


@pytest.mark.parametrize(("status", "reason"), [(401, "PROVIDER_AUTH"), (402, "PROVIDER_BALANCE")])
async def test_second_refusal_keeps_first_charge_and_reports_provider_failure(site, offline, status, reason):
    offline.side_effect = [reply(REVERSED), httpx.Response(status)]
    error(await site.http.post(PLAN, json=ASK), 503, "ASSISTANT_UNAVAILABLE")
    usage = site.budget.snapshot()
    assert usage["attempts"] == offline.call_count == 2
    assert usage["rejected"] == usage["failed"] == 1
    assert usage["estimated_micro_cny"] == CHARGE and not usage["pending"]
    assert site.report.snapshot()["http_process"]["reasons"] == {reason: 1}


@pytest.mark.parametrize(("text", "reason"), [
    ("分两注，哪注放红球11等我再决定", "scope"),
    ("两注，沿用之前的红球", "scope"),
    ("要两份，跨度互不相同", "measure"),
    ("帮我挑两张，和值按从小到大排", "measure"),
])
async def test_invalid_schema_cannot_hide_an_unresolvable_request(site, offline, text, reason):
    offline.side_effect = [reply(VALID | dict(rules=[KEEP | dict(kind="unknown")]))]
    result = body(await site.http.post(PLAN, json=ASK | dict(message=text)))
    assert result["status"] == "clarify" and result["repair_reason"] == reason
    assert result["requests"] == offline.call_count == 1


@pytest.mark.parametrize(("first", "second", "kind", "value"), [
    ("红球全要偶数", "红球一个偶数也不留", "odd", 0),
    ("红球都选单数", "红球全部双数", "odd", 6),
    ("红球四小两大", "红球四大两小", "small", 4),
    ("红球两偶四奇", "红球两奇四偶", "odd", 4),
])
async def test_inverse_counts_must_match_the_original_subjects(site, offline, first, second, kind, value):
    question = f"两组，第一组{first}，第二组{second}。"
    a = KEEP | dict(kind=kind, values=[value])
    b = EXCLUDE | dict(kind=kind, values=[6 - value])
    offline.side_effect = [reply(VALID | dict(rules=[a | dict(values=b["values"]), b])),
                           reply(VALID | dict(rules=[a, b]))]
    result = body(await site.http.post(PLAN, json=ASK | dict(message=question)))
    assert result["requests"] == offline.call_count == 2
    assert result["status"] == "ready" and result["repair_reason"] == "measure"
    assert [r["values"] for r in result["spec"]["rules"]] == [[value], [6 - value]]


async def test_unordered_blue_pool_is_not_a_sequence(site, offline):
    question = "挑两组，蓝球分别用02和14，先后不限，两个都用上。"
    blue = KEEP | dict(kind="keep_blue")
    fixed = [blue | dict(values=[n], targets=[i]) for i, n in enumerate([2, 14], 1)]
    pooled = [blue | dict(values=[2, 14], targets=[0]), GROUP]
    offline.side_effect = [reply(VALID | dict(rules=fixed)), reply(VALID | dict(rules=pooled))]
    result = body(await site.http.post(PLAN, json=ASK | dict(message=question)))
    assert result["repair_reason"] == "measure" and result["status"] == "ready"
    assert result["spec"]["rules"][0]["values"] == [2, 14]


@pytest.mark.parametrize("measure", ["和值", "跨度"])
async def test_cross_ticket_order_cannot_be_replaced_by_any_range(site, offline, measure):
    rule = KEEP | dict(kind="sum" if measure == "和值" else "span", targets=[0], values=[21, 30])
    offline.side_effect = [reply(VALID | dict(rules=[rule]))]
    result = body(await site.http.post(PLAN, json=ASK | dict(message=f"做两注，红球{measure}逐注递增")))
    assert result["status"] == "clarify" and result["repair_reason"] == "measure"
    assert result["requests"] == offline.call_count == 1


async def test_group_relation_on_blue_does_not_block_a_shared_measure(site, offline):
    total = KEEP | dict(kind="sum", values=[95, 125], targets=[0])
    offline.side_effect = [reply(VALID | dict(rules=[total, GROUP | dict(sources=[3])]))]
    result = body(await site.http.post(PLAN, json=ASK | dict(message="两注，和值95到125，蓝号互不相同")))
    assert result["requests"] == offline.call_count == 1 and result["status"] == "ready"


@pytest.mark.parametrize("bad", [
    KEEP | dict(kind="avoid_red"), KEEP | dict(kind="keep_blue"), KEEP | dict(soft=True),
])
async def test_semantic_feedback_is_derived_from_user_data_and_repairs_the_whole_proposal(site, offline, bad):
    corrupted = VALID | dict(rules=[bad, EXCLUDE, GROUP])
    offline.side_effect = [reply(corrupted), reply(VALID)]
    result = body(await site.http.post(PLAN, json=ASK))
    assert result["status"] == "ready" and result["repair_reason"] == "ball"
    assert result["requests"] == offline.call_count == 2
    wire = json.loads(offline.call_args.args[0].content)
    hints = json.loads(wire["messages"][1]["content"])["feedback"]
    assert hints["verified_rules"] == VALID["rules"]
    assert ("soft" in hints["instruction"]) == bad["soft"]


async def test_model_invented_conflict_can_be_repaired_but_human_conflict_cannot(site, offline):
    msg = ASK | dict(message="两注，第一注保留红球11，第二注排除红球11。")
    wrong = VALID | dict(rules=[KEEP, KEEP | dict(kind="avoid_red"), EXCLUDE])
    offline.side_effect = [reply(wrong), reply(VALID | dict(rules=[KEEP, EXCLUDE]))]
    result = body(await site.http.post(PLAN, json=msg))
    assert result["status"] == "ready" and result["requests"] == offline.call_count == 2


async def test_keeping_every_citation_does_not_allow_a_different_meaning_on_step_two(site, offline):
    second = VALID | dict(rules=[KEEP, EXCLUDE | dict(soft=True), GROUP])
    offline.side_effect = [reply(REVERSED), reply(second)]
    result = body(await site.http.post(PLAN, json=ASK))
    assert result["status"] == "clarify" and not result["spec"] and not result["evidence"]
    assert result["requests"] == offline.call_count == site.budget.snapshot()["failed"] == 2
