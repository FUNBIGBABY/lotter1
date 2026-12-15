"""I07-A offline request minimization, limits and accounting at the adapter boundary."""

import json
from dataclasses import replace
from unittest.mock import AsyncMock

import pytest

from app.assistant_models import MockAdapter, SuggestionInput, checked_candidate, prepare
from app.assistant_provider import ProviderAdapter, ProviderReply, _request, local_adapter, validate_limits
from app.assistant_quota import Policy
from app.assistant_runtime import AssistantRuntime, Declined, Unbilled
from app.service import View
from app.source import sample_feed
from tests.test_assistant_http import REQUEST
from tests.test_assistant_metering import anyio_backend, check, error, send, trial

pytestmark = pytest.mark.anyio


def context(action="complete"):
    feed = sample_feed("before")
    data = SuggestionInput.model_validate(REQUEST | dict(action=action, variant=27, message="不要转发这段文字"))
    return prepare(View(feed.read(), feed.now()), data)


def test_limits_are_strict_and_no_external_scenario_is_available():
    validate_limits(1, 1)
    validate_limits(4096, 2048)
    for key, maximum in (("max_input_bytes", 4096), ("max_output_tokens", 2048)):
        for invalid in (True, 0, -1, 1.0, "1", maximum + 1):
            with pytest.raises(ValueError):
                local_adapter(**{key: invalid})
    with pytest.raises(ValueError):
        local_adapter("external")


@pytest.mark.parametrize("action", ["analyze", "complete", "suggest"])
async def test_only_operation_required_constraints_and_aggregates_cross_the_boundary(action):
    ctx = context(action)
    assert not hasattr(ctx, "message")
    expected = {"action": action, "statistics": ctx.frequencies().model_dump()}
    if action != "analyze":
        keep = REQUEST["draft"]["pick" if action == "complete" else "locked"]
        expected.update(variant=27, required_reds=keep["reds"], required_blue=keep["blue"],
                        excluded_reds=[1, 3], excluded_blues=[4, 8])
    request = json.dumps(expected, separators=(",", ":")).encode()
    result = await MockAdapter().generate(ctx)
    reply = json.dumps(result, separators=(",", ":")).encode()
    transport = AsyncMock(return_value=ProviderReply(reply, 15))
    adapter = ProviderAdapter(transport, max_input_bytes=len(request), max_output_tokens=15)
    assert await adapter.generate(ctx) == result
    transport.assert_awaited_once_with(request, max_output_tokens=15)
    with pytest.raises(Declined) as caught:
        await ProviderAdapter(transport, max_input_bytes=len(request) - 1).generate(ctx)
    assert caught.value.report_reason == "INPUT_LIMIT" and transport.await_count == 1

    actual = await local_adapter(max_output_tokens=len(reply)).generate(ctx)
    assert actual == result
    checked_candidate(ctx, actual)
    assert await local_adapter(max_output_tokens=len(reply) - 1).generate(ctx) is None


async def test_only_ask_can_send_a_question_and_offline_simulation_cannot_answer():
    ctx = context("suggest")
    question = "你可以根据过去10期中奖走势为我生成一期吗"
    for action in ("analyze", "complete", "suggest"):
        assert _request(replace(ctx, action=action, question=question)) == _request(replace(ctx, action=action))
    ask = replace(ctx, action="ask", question=question)
    assert json.loads(_request(ask)) == json.loads(_request(ctx)) | dict(action="ask", question=question)
    with pytest.raises(Declined):
        await local_adapter().generate(ask)


async def test_invalid_or_overlong_responses_never_produce_a_partial_candidate():
    ctx = context()
    valid = json.dumps(await MockAdapter().generate(ctx)).encode()
    for bad in (None, True, 0, -1, 16, 14.5, "5"):
        send_reply = AsyncMock(return_value=ProviderReply(valid, bad))
        assert await ProviderAdapter(send_reply, max_output_tokens=15).generate(ctx) is None
    for bad in (valid.decode(), b"\xff", valid + b" " * 4096, valid + b"{}",
                b'{"candidate":null,' + valid[1:], b"[" * 1800 + b"]" * 1800):
        send_reply = AsyncMock(return_value=ProviderReply(bad, 1))
        assert await ProviderAdapter(send_reply).generate(ctx) is None


@pytest.mark.parametrize("options,reason", [
    (dict(scenario="key-invalid"), "PROVIDER_AUTH"),
    (dict(scenario="balance-low"), "PROVIDER_BALANCE"),
    (dict(max_input_bytes=1), "INPUT_LIMIT"),
])
async def test_unbilled_failures_are_private_and_release_both_reservations(options, reason, caplog):
    async with trial(local_adapter(**options), policy=Policy(guest_limit=1, budget_units=2)) as (http, _, runtime):
        with pytest.raises(Unbilled) as caught:
            await runtime.generate(context())
        assert caught.value.report_reason == reason and caught.value.__context__ is None
        await check(http, 1)
        response = await send(http)
        error(response, 503, "ASSISTANT_UNAVAILABLE")
        assert reason not in response.text + caplog.text
        await check(http, 1)


async def test_transport_cannot_pass_arbitrary_text_into_reports():
    send_reply = AsyncMock(side_effect=Declined("private details", report_reason="private details"))
    runtime = AssistantRuntime(ProviderAdapter(send_reply), enabled=True)
    with pytest.raises(Unbilled) as caught:
        await runtime.generate(context())
    assert caught.value.report_reason is None and caught.value.__context__ is None
    assert "private" not in str(caught.value.problem)
    send_reply.assert_awaited_once()


@pytest.mark.parametrize("options", [dict(max_output_tokens=1), dict(scenario="invalid"), dict(scenario="miscount")])
async def test_completed_invalid_reply_costs_simulated_budget_but_no_guest_turn(options):
    async with trial(local_adapter(**options), policy=Policy(guest_limit=1, budget_units=2)) as (http, _, _):
        await check(http, 1)
        error(await send(http), 502, "INVALID_SUGGESTION")
        await check(http, 1, available=False)
