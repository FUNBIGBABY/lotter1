"""AI05 tool-call wire format and per-step accounting. No actual model or durable receipts."""

import json
from uuid import uuid4

import httpx
import pytest

from app import deepseek_budget
from app.agent_modes import MODES, disconnected
from app.agent_protocol import ToolCall, sent_step
from app.assistant_runtime import Declined
from app.deepseek_budget import DeepSeekBudget
from app.deepseek_transport import DeepSeekTransport
from app.personal_budget import PersonalBudget
from app.service import ApiError
from tests.test_deepseek_transport import KEY, PRIVATE, USAGE, anyio_backend, envelope, network

pytestmark = pytest.mark.anyio
PROMPT = [{"role": "system", "content": '调用工具后仅输出 JSON {"answer":"说明"}。'},
          {"role": "user", "content": '{"question":"避开上期，给我一注。"}'}]
DRAW, PICK = "get_previous_draw", "generate_ticket"
TOOLS = [{"type": "function", "function": {"name": name, "parameters": {"type": "object"}}}
         for name in (DRAW, PICK)]
COST = USAGE["prompt_tokens"] * 2 + USAGE["completion_tokens"] * 8


@pytest.fixture
def agent(tmp_path, monkeypatch, network):
    monkeypatch.setattr(deepseek_budget, "DB_PATH", tmp_path / "agent.sqlite3")
    return DeepSeekTransport(KEY, PersonalBudget())


def call(name=DRAW, args="{}", key="call_1"):
    return dict(type="function", id=key, function=dict(name=name, arguments=args))


def calls(*items):
    result = envelope({})
    result["choices"][0] = dict(finish_reason="tool_calls", message={
        "role": "assistant", "content": None, "tool_calls": list(items), "reasoning_content": PRIVATE,
    })
    return result


def initial(**changes):
    return dict(messages=PROMPT, tools=TOOLS, step=1, mode="smart", task_id=str(uuid4())) | changes


def continuation(request, prior, tools=None):
    return request | dict(step=2, tools=tools or [], messages=[
        *request["messages"], prior.message, *[
            dict(role="tool", tool_call_id=item.id, content='{"ticket_ref":"A"}') for item in prior.calls
        ],
    ])


@pytest.mark.parametrize("mode", ["smart", "deep"])
async def test_two_calls_one_exchange_then_explanation_with_no_permissions(agent, network, caplog, mode):
    first = initial(mode=mode)
    answer = "红球分布在不同区间。"
    final = envelope(dict(answer=answer))
    final["choices"][0]["message"]["reasoning_content"] = PRIVATE
    raw = [call(), call(PICK, '{"style":"balanced"}', "call_2")]
    indexed = [item | {"index": i} for i, item in enumerate(raw)]
    network.side_effect = [httpx.Response(200, json=calls(*indexed)), httpx.Response(200, json=final)]
    sent = []
    token = sent_step.set(sent.append)
    try:
        turn = await agent.agent_turn(**first)
        assert turn.answer is None
        assert turn.calls == (ToolCall("call_1", DRAW, {}), ToolCall("call_2", PICK, {"style": "balanced"}))
        assert turn.message["tool_calls"] == raw
        assert PRIVATE not in repr(turn) and "balanced" not in repr(turn.calls)
        reply = await agent.agent_turn(**continuation(first, turn))
    finally:
        sent_step.reset(token)
    assert sent == [1, 2] and reply.answer == answer and not reply.calls
    assert PRIVATE not in str(reply.message) + caplog.text
    wire, follow = [json.loads(request.args[0].content) for request in network.await_args_list]
    for body in (wire, follow):
        assert body["max_tokens"] == MODES[mode].output_tokens
        assert body["thinking"]["type"] == ("enabled" if mode == "deep" else "disabled")
        assert not body["stream"] and "tool_choice" not in body
        assert first["task_id"] not in str(body) and KEY not in str(body)
    assert wire["messages"] == PROMPT and wire["tools"] == TOOLS and PRIVATE not in str(wire)
    assert "tools" not in follow and follow["response_format"] == {"type": "json_object"}
    assert follow["messages"][2] == turn.message
    assert [part["tool_call_id"] for part in follow["messages"][3:]] == ["call_1", "call_2"]
    assert (PRIVATE in str(follow)) == (mode == "deep")
    report = PersonalBudget().snapshot()
    assert report["estimated_micro_cny"] == COST * 2 and report["held_micro_cny"] == 0
    assert report["success"] == network.await_count == 2


async def test_narrow_second_step_can_generate_once_but_never_repeat_or_send_a_third(agent, network):
    request = initial()
    network.side_effect = [
        httpx.Response(200, json=calls(call())),
        httpx.Response(200, json=calls(call(PICK, '{"style":"rare"}', "call_2"))),
    ]
    one = await agent.agent_turn(**request)
    next_step = continuation(request, one, TOOLS[1:])
    two = await agent.agent_turn(**next_step)
    assert two.calls == (ToolCall("call_2", PICK, {"style": "rare"}),)
    for other in (next_step, next_step | {"step": 3}, request):
        with pytest.raises(Declined):
            await agent.agent_turn(**other)
    assert PersonalBudget().snapshot()["attempts"] == network.await_count == 2


@pytest.mark.parametrize("bad", [
    calls(), calls(call("get_ticket_facts")), calls(call("write_pick")),
    calls(call(), call(PICK)), calls(call(), call(key="other")),
    calls(call(key="")), calls(call(key="call\n1")), calls(call(key=1)),
    calls(call() | {"type": "server_tool"}), calls(call() | {"extra": True}),
    calls(call() | {"index": False}), calls(call() | {"index": "0"}),
    calls(call() | {"index": 1}), calls(call() | {"index": 0, "extra": True}),
    calls(call() | {"index": 0}, call(PICK, key="call_2") | {"index": 0}),
    calls(call(args='{"one":1,"one":2}')), calls(call(args='{"key":{"a":1,"a":2}}')),
    calls(call(args="[]")), calls(call(args="{}{}")), calls(call(args={})),
    calls(call(args='{"n":NaN}')), calls(call(args='{"n":1e999}')),
    calls(call(args='{"key":"' + "x" * 1024 + '"}')),
    envelope(dict(candidate=None, answer="说明")), envelope(dict(answer="  ")),
    envelope(dict(answer="答" * 2001)), envelope(dict(answer=123)),
])
async def test_malformed_turn_rejected_as_a_whole_after_settling_usage(agent, network, bad):
    network.return_value = httpx.Response(200, json=bad)
    with pytest.raises(ValueError) as caught:
        await agent.agent_turn(**initial())
    assert PRIVATE not in str(caught.value) and caught.value.__context__ is None
    report = PersonalBudget().snapshot()
    assert report["failed"] == network.await_count == 1
    assert report["estimated_micro_cny"] == COST and report["pending"] == 0


@pytest.mark.parametrize("fault", ["length", "role", "stop", "server", "answer", "usage", "reasoning"])
async def test_ambiguous_response_never_executes_a_tool(agent, network, fault):
    response = calls(call())
    choice = response["choices"][0]
    if fault in ("length", "stop"):
        choice["finish_reason"] = fault
    elif fault == "role":
        choice["message"]["role"] = "user"
    elif fault == "server":
        choice["message"]["server_tool_calls"] = [{"name": DRAW}]
    elif fault == "answer":
        choice.update(finish_reason="stop", message=dict(role="assistant", content='{"answer":"a","answer":"b"}'))
    elif fault == "usage":
        response["usage"] = dict(prompt_tokens=MODES["deep"].prompt_tokens + 1, completion_tokens=5)
    elif fault == "reasoning":
        choice["message"]["reasoning_content"] = {}
    network.return_value = httpx.Response(200, json=response)
    with pytest.raises(ValueError):
        await agent.agent_turn(**initial(mode="deep"))
    report = PersonalBudget().snapshot()
    assert report["failed"] == network.await_count == 1
    assert report["over_limit"] == (fault == "usage")


async def test_request_structure_size_and_tool_allowlist_checked_before_spending(agent, network):
    for request in [
        initial(mode="premium"), initial(step=True), initial(step=0), initial(step=2, mode="quick"),
        initial(task_id="not-an-id"), initial(messages=PROMPT[::-1]), initial(messages=PROMPT + PROMPT),
        initial(messages=[PROMPT[0], PROMPT[1] | {"metadata": PRIVATE}]),
        initial(tools=[]), initial(tools=TOOLS * 2), initial(tools=[{"type": "web_search"}]),
        initial(tools=[dict(type="function", function=dict(name="write_pick"))]),
        initial(tools=[dict(type="function", function=dict(name=PICK, description="问" * 3000))]),
    ]:
        with pytest.raises(Declined) as caught:
            await agent.agent_turn(**request)
        assert caught.value.report_reason == "INPUT_LIMIT"
    with pytest.raises(Declined):
        await DeepSeekTransport(KEY, DeepSeekBudget()).agent_turn(**initial())
    assert PersonalBudget().snapshot()["attempts"] == DeepSeekBudget().snapshot()["attempts"] == 0
    network.assert_not_awaited()


async def test_replay_cannot_leak_another_message_or_overflow_context(agent, network):
    network.return_value = httpx.Response(200, json=calls(call()))
    request = initial(mode="deep")
    first = await agent.agent_turn(**request)
    valid = continuation(request, first)
    messages = valid["messages"]
    with pytest.raises(Declined):
        await agent.agent_turn(**(valid | {"tools": TOOLS}))
    for changes in (messages[:-1], messages + [PROMPT[1]],
                    messages[:-1] + [messages[-1] | {"tool_call_id": "other"}],
                    messages[:2] + [first.message | {"reasoning_content": "x" * 12288}, messages[-1]]):
        with pytest.raises(Declined):
            await agent.agent_turn(**(valid | {"messages": changes}))
    assert PersonalBudget().snapshot()["attempts"] == network.await_count == 1


async def test_revoke_while_waiting_for_reservation_releases_only_unsent_step(agent, network):
    request = initial()
    network.return_value = httpx.Response(200, json=calls(call()))
    first = await agent.agent_turn(**request)

    async def revoke():
        assert PersonalBudget().snapshot()["held_micro_cny"] == MODES["smart"].reserve_micro_cny
        raise ApiError(409, "STALE_ISSUE", "已变更")

    sent = []
    scope, token = disconnected.set(revoke), sent_step.set(sent.append)
    try:
        with pytest.raises(ApiError, match="STALE_ISSUE"):
            await agent.agent_turn(**continuation(request, first))
    finally:
        sent_step.reset(token)
        disconnected.reset(scope)
    report = PersonalBudget().snapshot()
    assert report["held_micro_cny"] == 0 and report["estimated_micro_cny"] == COST
    assert report["attempts"] == network.await_count == 1 and sent == []


async def test_unknown_second_step_receipt_stays_frozen_without_retry(agent, network):
    request = initial()
    network.side_effect = [httpx.Response(200, json=calls(call())), httpx.ReadTimeout(PRIVATE)]
    sent = []
    token = sent_step.set(sent.append)
    try:
        first = await agent.agent_turn(**request)
        with pytest.raises(TimeoutError) as caught:
            await agent.agent_turn(**continuation(request, first))
        assert caught.value.__context__ is None
    finally:
        sent_step.reset(token)
    report = PersonalBudget().snapshot()
    assert report["pending"] == 1 and report["estimated_micro_cny"] == COST
    assert report["held_micro_cny"] == MODES["smart"].reserve_micro_cny
    assert report["attempts"] == network.await_count == 2 and sent == [1, 2]
