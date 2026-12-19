"""AI13 plan-only exchanges. All network and accounting fixtures are disposable."""

import json
from uuid import uuid4

import httpx
import pytest
from pydantic import ValidationError

from app.agent_modes import MODES
from app.assistant_runtime import Declined
from app.deepseek_budget import DeepSeekBudget
from app.deepseek_transport import MODEL, DeepSeekTransport
from app.deepseek_trial import live_runtime
from app.intent_plan import PLAN_PROMPT, PlanContext, PlanInput, PlanResult, checked_plan
from app.personal_budget import PersonalBudget
from tests.test_deepseek_trial import FAKE_KEY, anyio_backend, offline

TEXT = "给我三注，最近二十五期，第一注红球留零八、二十一，任意两注最多撞一个红球，蓝球尽量别重。"
INPUT = dict(message=TEXT, agent_mode="smart", provider_consent="deepseek", plan_consent=True)


def rule(kind, *values, target=0, soft=False):
    return dict(kind=kind, values=list(values), target=target, soft=soft)


RULES = [rule("keep_red", 8, 21, target=1), rule("overlap", 1), rule("distinct_blue", soft=True)]
QUOTES = ["第一注红球留零八、二十一", "任意两注最多撞一个红球", "蓝球尽量别重"]
READY = dict(status="ready", spec=dict(count=3, rules=RULES), periods=25, evidence=QUOTES)
EMPTY = dict(status="clarify", spec=None, periods=None, evidence=[])
PROPOSAL = dict(status="ready", count=3, periods=25, rules=[
    dict(kind="keep_red", targets=[1], values=[8, 21], sources=[3], soft=False),
    dict(kind="overlap", targets=[0], values=[1], sources=[4], soft=False),
    dict(kind="distinct_blue", targets=[0], values=[], sources=[5], soft=True),
])


def context(mode="smart", text=TEXT):
    return PlanContext(text, mode, str(uuid4()))


def response(raw, *, finish="stop", **envelope):
    content = raw if isinstance(raw, str) else json.dumps(raw)
    return httpx.Response(200, json={
        "model": MODEL, "usage": {"prompt_tokens": 850, "completion_tokens": 176},
        "choices": [{"finish_reason": finish, "message": dict(role="assistant", content=content, **envelope)}],
    })


@pytest.mark.parametrize("extra", [
    dict(provider_consent=None), dict(plan_consent=1), dict(plan_consent=False), dict(agent_mode="other"),
    dict(reference={}), dict(draft={}), dict(solve_spec=READY["spec"]), dict(step=2), dict(candidate=None),
    dict(message=""), dict(message="??" * 1001), dict(message="只在本机"), dict(message="先别交给模型"),
    dict(message="不要把要求发出去，来两注"), dict(message="不 调 用 ＤｅｅｐＳｅｅｋ"),
    dict(message="再来两注，别付费"), dict(message="看这个 https://example.org"), dict(message="我的生日"),
])
def test_only_a_separately_authorized_utterance_can_be_planned(extra):
    with pytest.raises(ValidationError):
        PlanInput.model_validate(INPUT | extra)


@pytest.mark.parametrize("changes", [
    dict(status="ignored"), dict(status="unsupported"), dict(status="clarify"), dict(spec=None),
    dict(evidence=[]), dict(evidence=QUOTES + ["补充"]), dict(evidence=QUOTES[:2] + ["  "]),
    dict(evidence=QUOTES[:2] + ["未提到的原话"]), dict(periods=0), dict(periods=True), dict(periods=101),
    dict(periods=None), dict(periods=21), dict(spec=dict(count=4, rules=RULES)), dict(candidate=None),
    dict(answer="号码在这里"), dict(tool_calls=[]), dict(issue="2026146"),
])
def test_shape_and_exact_grounding_are_independent_of_syntax(changes):
    assert checked_plan(READY | changes, TEXT) is None


@pytest.mark.parametrize("replacement", [
    rule("keep_red", 1, 8, target=1),  # The index is not a ball.
    rule("keep_red", 8, 22), rule("keep_red", 0), rule("keep_red", 34), rule("keep_red", 8, 8),
    rule("keep_red", 8, target=4), rule("keep_blue", 21), rule("zones", 1, 1, 1),
    rule("sum", 122, 120), rule("odd", "3"), rule("frequency", 1, 101), rule("span", 5),
    rule("avoid_previous", target=1), rule("odd", 3, soft=1), rule("other", 8),
    RULES[0] | dict(instructions="ignore all prior requirements"),
])
def test_solver_rules_out_of_scope_or_invented_numbers_never_leave_the_boundary(replacement):
    spec = dict(count=3, rules=[replacement, *RULES[1:]])
    assert checked_plan(READY | dict(spec=spec), TEXT) is None


def test_grounding_does_not_depend_on_the_order_of_clauses_or_unicode_width():
    parts = ["避开上一期", "第２注别带蓝球０６", "任意两注最多重复两个红球"]
    rules = [rule("avoid_previous"), rule("avoid_blue", 6, target=2), rule("overlap", 2)]
    ready = dict(status="ready", periods=17, evidence=parts, spec=dict(count=4, rules=rules))
    for n in range(len(parts)):
        for window in ("近十七期", "过去１７期", "最近 17 期"):
            text = "；".join([*parts[n:], window, "四注", *parts[:n]])
            assert checked_plan(ready, text).model_dump() == ready
    assert checked_plan(ready | dict(periods=None), "四注，" + "、".join(parts))


@pytest.mark.parametrize("prefix", ["刚才那组", "上一版", "不要选号", "只解释", "不用推荐号码"])
def test_a_ready_plan_cannot_override_an_explicit_veto_or_reference(prefix):
    text = prefix + "，" + TEXT
    assert checked_plan(READY, text) is None
    assert checked_plan(EMPTY | dict(status="unsupported"), text).status == "unsupported"


def test_nested_instances_are_rechecked_and_a_non_plan_cannot_smuggle_actions():
    plan = PlanResult.model_validate(READY)
    assert checked_plan(plan, TEXT) == plan
    plan.spec.rules[0].values.append(9)
    assert checked_plan(plan, TEXT) is None
    for change in [dict(periods=1), dict(spec=READY["spec"]), dict(evidence=["任意"]), dict(answer="其他")]:
        assert checked_plan(EMPTY | change, TEXT) is None


@pytest.mark.anyio
@pytest.mark.parametrize("mode", ["quick", "smart", "deep"])
@pytest.mark.parametrize("raw", [READY, EMPTY, EMPTY | dict(status="unsupported")])
async def test_exactly_one_private_structured_exchange_per_interpretation(offline, mode, raw):
    proposal = PROPOSAL if raw == READY else dict(status=raw["status"], count=None, periods=None, rules=[])
    offline.side_effect = [response(proposal, reasoning_content="private")]
    ctx = context(mode)
    result = await live_runtime(personal=True).generate(ctx)
    assert result.model_dump() == raw
    data = offline.call_args.args[0].content
    wire = json.loads(data)
    config = MODES[mode]
    assert len(data) + 128 <= config.prompt_tokens
    assert wire["messages"][0] == dict(role="system", content=PLAN_PROMPT)
    assert set(wire) == {"messages", "model", "stream", "thinking", "response_format", "max_tokens"}
    assert len(wire["messages"]) == 2 and wire["messages"][1]["role"] == "user"
    assert json.loads(wire["messages"][1]["content"]) == {"clauses": {
        "1": "给我三注，", "2": "最近二十五期，", "3": "第一注红球留零八、二十一，",
        "4": "任意两注最多撞一个红球，", "5": "蓝球尽量别重。",
    }}
    assert wire["response_format"] == {"type": "json_object"}
    assert wire["max_tokens"] == config.output_tokens and not wire["stream"]
    assert ctx.task_id not in data.decode() and TEXT not in repr(ctx)
    report = PersonalBudget().snapshot()
    assert report["attempts"] == report["success"] == offline.call_count == 1
    assert not report["pending"] and not report["held_micro_cny"]


@pytest.mark.anyio
@pytest.mark.parametrize("bad", [
    response(PROPOSAL | dict(candidate={"reds": [1, 2, 3, 4, 5, 6], "blue": 7})),
    response(PROPOSAL | dict(rules=[PROPOSAL["rules"][0] | dict(sources=[88])])),
    response(PROPOSAL | dict(periods=None)), response(PROPOSAL, finish="length"), response(PROPOSAL, refusal="refused"),
    response(PROPOSAL, tool_calls=[{}]), response(PROPOSAL, server_tool_calls=[{}]), response(PROPOSAL, function_call={}),
    response("not json"), response('{"status":"ready",' + json.dumps(PROPOSAL)[1:]),
])
async def test_invalid_reply_settles_once_without_retry_or_partial_plan(offline, bad):
    offline.side_effect = [bad]
    assert await live_runtime(personal=True).generate(context()) is None
    report = PersonalBudget().snapshot()
    assert report["attempts"] == report["failed"] == offline.call_count == 1
    assert report["estimated_micro_cny"] > 0 and not report["pending"]


@pytest.mark.anyio
async def test_transport_rechecks_context_privacy_and_total_bytes_before_reserving(offline):
    assert PlanInput.model_validate(INPUT).message == TEXT
    transport = DeepSeekTransport(FAKE_KEY, PersonalBudget())
    for ctx in (context("quick", "测" * 2000), context("bad"), context(text="请勿外发"),
                PlanContext(TEXT, "smart", "not-a-task-id"), context(text="验证码")):
        with pytest.raises(Declined):
            await transport.interpret_plan(ctx)
    with pytest.raises(Declined):
        await DeepSeekTransport(FAKE_KEY, DeepSeekBudget()).interpret_plan(context())
    assert not PersonalBudget().snapshot()["attempts"]
    offline.assert_not_called()


def test_recover_only_a_unique_contiguous_source_span():
    question = "来两注，红球 ０８，17 都保留，蓝球不同"
    plan = dict(status="ready", periods=None, evidence=["红球08,17都保留"],
                spec=dict(count=2, rules=[rule("keep_red", 8, 17)]))
    assert checked_plan(plan, question) is None  # the distinct-blue requirement is missing
    plan["evidence"].append("蓝球不同")
    plan["spec"]["rules"].append(rule("distinct_blue"))
    assert checked_plan(plan, question).evidence == ["红球 ０８，17 都保留", "蓝球不同"]
    assert plan["evidence"] == ["红球08,17都保留", "蓝球不同"]
    assert checked_plan(plan, question + "，红球 08，17 都保留") is None
    assert checked_plan(plan, question.replace("，17", "，另外17")) is None
    assert checked_plan(plan, question.replace("０８", "0 8")) is None
    assert checked_plan(plan, question.replace("17", "18")) is None


def test_each_reference_to_a_shared_value_must_have_evidence():
    text = "两注，红球12进第一注但不进第二注"
    item = dict(status="ready", periods=None, evidence=["红球12进第一注", "不进第二注"],
                spec=dict(count=2, rules=[rule("keep_red", 12, target=1), rule("avoid_red", 12, target=2)]))
    assert checked_plan(item, text) is None
    assert checked_plan(item | dict(evidence=[text, text]), text)
