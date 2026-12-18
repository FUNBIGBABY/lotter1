"""Personal caps, message minimization and dispatch races. HTTP is always intercepted."""

import asyncio
import json
import threading
from dataclasses import replace
from uuid import uuid4

import httpx
import pytest

from app import deepseek_budget
from app.agent_modes import MODES, disconnected
from app.assistant_models import Candidate, PreviousReply
from app.assistant_provider import ProviderAdapter, _encode, _request
from app.assistant_runtime import Declined
from app.deepseek_budget import BudgetError, DeepSeekBudget
from app.deepseek_transport import AGENT_RESPONSE_BYTES, DeepSeekTransport
from app.personal_budget import PersonalBudget
from tests.test_assistant_analysis import context
from tests.test_deepseek_transport import KEY, anyio_backend, envelope, network

pytestmark = pytest.mark.anyio


@pytest.fixture
def ledger(tmp_path, monkeypatch, network):
    monkeypatch.setattr(deepseek_budget, "DB_PATH", tmp_path / "offline.sqlite3")
    return PersonalBudget()


def question(mode="smart"):
    previous = PreviousReply(answer="摘录" * 48, candidate=Candidate(reds=[2, 6, 8, 15, 19, 26], blue=2))
    return replace(context(), question="问" * (500 if mode == "quick" else 2000), previous=previous,
                   agent_mode=mode, task_id=str(uuid4()))


@pytest.mark.parametrize("mode", MODES)
async def test_large_followup_preserves_scope_and_discards_reasoning(ledger, network, caplog, mode):
    ctx = question(mode)
    config = MODES[mode]
    content = dict(answer="参考" * (200 if mode == "quick" else 1000), candidate=None)
    response = envelope(content)
    usage = dict(prompt_tokens=config.prompt_tokens, completion_tokens=config.output_tokens)
    if config.thinking:
        response["choices"][0]["message"]["reasoning_content"] = "private-chain" * 1600
        usage["completion_tokens_details"] = {"reasoning_tokens": 1500}
    response["usage"] = usage

    def receive(request):
        assert ledger.snapshot()["held_micro_cny"] == config.reserve_micro_cny
        assert request.extensions["timeout"]["read"] == config.timeout_seconds
        assert ctx.task_id.encode() not in request.content
        system, user = json.loads(request.content)["messages"]
        assert user["content"] == _request(ctx).decode()
        assert "agent_mode" not in user["content"] and "reasoning_content" not in user["content"]
        assert ctx.question not in system["content"] and ctx.previous.answer not in system["content"]
        assert str({"quick": 500, "smart": 1000, "deep": 2000}[mode]) + "字" in system["content"]
        return httpx.Response(200, json=response)

    network.side_effect = receive
    reply = await ProviderAdapter(DeepSeekTransport(KEY, ledger)).generate(ctx)
    assert reply == content | {"statistics": ctx.frequencies().model_dump()}
    assert "private-chain" not in caplog.text and ctx.question not in caplog.text
    totals = ledger.snapshot()
    assert totals["estimated_micro_cny"] == config.reserve_micro_cny
    assert totals["held_micro_cny"] == 0
    assert totals["success"] == network.await_count == 1


async def test_no_budget_or_scope_escalation_at_either_boundary(ledger, network):
    agent, trial = DeepSeekTransport(KEY, ledger), DeepSeekTransport(KEY, DeepSeekBudget())
    ctx = question()
    adapter = ProviderAdapter(agent)
    for override in (dict(agent_mode=None), dict(task_id=None), dict(agent_mode="unknown"),
                     dict(task_id="not-a-task"), dict(question="问" * 2001),
                     dict(question="问" * 600 + "test@example.org"), dict(agent_mode="quick")):
        with pytest.raises(Declined):
            await adapter.generate(replace(ctx, **override))
    wire = _request(context())
    auth = dict(agent_mode="smart", task_id=ctx.task_id)
    for transport, body, cap, metadata in (
        (trial, wire, 512, auth), (agent, wire, 512, {}), (agent, wire, 2049, auth),
        (agent, _encode(json.loads(wire) | {"agent_mode": "deep"}), 2048, auth),
        (agent, _encode(json.loads(wire) | {"task_id": ctx.task_id}), 2048, auth),
        (agent, _encode(json.loads(wire) | {"reasoning_content": "secret"}), 2048, auth),
    ):
        with pytest.raises(Declined):
            await transport(body, max_output_tokens=cap, **metadata)
    assert ledger.snapshot()["pending"] == ledger.snapshot()["attempts"] == 0
    assert DeepSeekBudget().snapshot()["attempts"] == 0
    network.assert_not_awaited()


@pytest.mark.parametrize("fault", ["tool", "long", "private", "truncated", "overrun"])
async def test_invalid_paid_content_does_not_create_a_card_or_trigger_a_retry(ledger, network, fault):
    raw = dict(answer={"long": "答" * 2001, "private": "test@example.org"}.get(fault, "仅供参考。"), candidate=None)
    response = envelope(raw)
    choice = response["choices"][0]
    if fault == "tool":
        choice["message"]["tool_calls"] = [{"id": "unexpected"}]
    if fault == "truncated":
        choice["finish_reason"] = "length"
    if fault == "overrun":
        response["usage"] = dict(prompt_tokens=8193, completion_tokens=50)
    network.return_value = httpx.Response(200, json=response)
    assert await ProviderAdapter(DeepSeekTransport(KEY, ledger)).generate(question()) is None
    report = ledger.snapshot()
    assert report["failed"] == network.await_count == 1
    assert report["estimated_micro_cny"] > 0 and report["pending"] == 0
    assert report["over_limit"] == (fault == "overrun")


@pytest.mark.parametrize("fault", ["wire", "usage"])
async def test_invalid_envelope_cannot_release_a_pending_hold(ledger, network, fault):
    response = envelope(dict(answer="仅供参考。", candidate=None))
    if fault == "wire":
        response["choices"][0]["message"]["reasoning_content"] = "x" * AGENT_RESPONSE_BYTES
    else:
        response["usage"]["completion_tokens_details"] = {"reasoning_tokens": 117}
    network.return_value = httpx.Response(200, json=response)
    with pytest.raises(RuntimeError, match="模型调用未能确认"):
        await ProviderAdapter(DeepSeekTransport(KEY, ledger)).generate(question("deep"))
    assert ledger.snapshot()["held_micro_cny"] == MODES["deep"].reserve_micro_cny
    network.assert_awaited_once()


async def test_dispatch_refusal_releases_the_unsent_hold(ledger, network, monkeypatch):
    def refuse(ticket):
        raise BudgetError("BUDGET_EXHAUSTED")

    monkeypatch.setattr(ledger, "mark_sent", refuse)
    with pytest.raises(Declined) as exc:
        await ProviderAdapter(DeepSeekTransport(KEY, ledger)).generate(question())
    assert exc.value.report_reason == "BUDGET_EXHAUSTED"
    report = ledger.snapshot()
    assert report["attempts"] == report["held_micro_cny"] == 0
    network.assert_not_awaited()


async def test_disconnect_between_reservation_and_dispatch_is_scoped_to_the_task(ledger, network):
    async def stopped():
        assert ledger.snapshot()["held_micro_cny"] == MODES["smart"].reserve_micro_cny
        return True

    adapter = ProviderAdapter(DeepSeekTransport(KEY, ledger))
    token = disconnected.set(stopped)
    try:
        pending = asyncio.create_task(adapter.generate(question()))
    finally:
        disconnected.reset(token)
    with pytest.raises(Declined) as exc:
        await pending
    assert exc.value.report_reason == "REQUEST_STOPPED"
    report = ledger.snapshot()
    assert report["attempts"] == report["held_micro_cny"] == 0
    network.assert_not_awaited()
    network.return_value = httpx.Response(200, json=envelope(dict(answer="仅供参考。", candidate=None)))
    assert (await adapter.generate(question()))["answer"] == "仅供参考。"
    network.assert_awaited_once()


@pytest.mark.parametrize("dispatched", [False, True])
async def test_cancellation_releases_only_a_not_yet_dispatched_reservation(ledger, network, monkeypatch, dispatched):
    loop = asyncio.get_running_loop()
    entered, resume = asyncio.Event(), threading.Event()
    reserve = ledger.reserve

    def blocked_reservation(**kwargs):
        ticket = reserve(**kwargs)
        loop.call_soon_threadsafe(entered.set)
        assert resume.wait(5)
        return ticket

    async def blocked_response(request):
        entered.set()
        await asyncio.Event().wait()

    if not dispatched:
        monkeypatch.setattr(ledger, "reserve", blocked_reservation)
    network.side_effect = blocked_response
    task = asyncio.create_task(ProviderAdapter(DeepSeekTransport(KEY, ledger)).generate(question()))
    try:
        await asyncio.wait_for(entered.wait(), timeout=5)
        assert ledger.snapshot()["held_micro_cny"] == MODES["smart"].reserve_micro_cny
    finally:
        task.cancel()
        resume.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    report = ledger.snapshot()
    assert report["attempts"] == report["pending"] == network.await_count == int(dispatched)
    assert report["held_micro_cny"] == (MODES["smart"].reserve_micro_cny if dispatched else 0)
