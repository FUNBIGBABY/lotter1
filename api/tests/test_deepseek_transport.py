"""No live service, environment secrets or persistent trial receipts in these tests."""

import asyncio
import json
import threading
from dataclasses import replace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest

from app import deepseek_budget, deepseek_transport
from app.assistant_models import MockAdapter, checked_candidate
from app.assistant_provider import ProviderAdapter, _encode, _request
from app.assistant_runtime import Declined
from app.deepseek_budget import BudgetError, DeepSeekBudget
from app.deepseek_transport import MAX_RESPONSE_BYTES, DeepSeekTransport
from tests.test_assistant_provider import anyio_backend, context

pytestmark = pytest.mark.anyio
KEY = "offline-placeholder"
PRIVATE = "private-response-body"
USAGE = dict(prompt_tokens=221, completion_tokens=116, prompt_cache_hit_tokens=18,
             prompt_cache_miss_tokens=203, prompt_tokens_details={"cached_tokens": 18}, total_tokens=337)


def envelope(result):
    message = dict(role="assistant", content=json.dumps(result), metadata=PRIVATE)
    return dict(model="deepseek-flash", usage=USAGE.copy(), choices=[dict(finish_reason="stop", message=message)])


@pytest.fixture(autouse=True)
def network(monkeypatch):
    handler = AsyncMock()
    client = httpx.AsyncClient

    def transport(**kwargs):
        assert kwargs["trust_env"] is False and kwargs["retries"] == 0
        return httpx.MockTransport(handler)

    def offline_client(**kwargs):
        assert kwargs["trust_env"] is False and kwargs["follow_redirects"] is False
        assert isinstance(kwargs["transport"], httpx.MockTransport)
        return client(**kwargs)

    monkeypatch.setattr(httpx, "AsyncHTTPTransport", transport)
    monkeypatch.setattr(httpx, "AsyncClient", offline_client)
    return handler


@pytest.fixture
def budget():
    ledger = Mock(spec=DeepSeekBudget)
    ledger.reserve.return_value = 12
    return ledger


@pytest.mark.parametrize("action", ["complete", "suggest", "analyze"])
async def test_fixed_request_and_validated_reply_without_original_text(action, network, budget, caplog):
    ctx = context(action)
    expected = await MockAdapter().generate(ctx)
    main = threading.get_ident()

    def outside_event_loop(*args, **kwargs):
        assert threading.get_ident() != main
        return 12

    def respond(request):
        budget.reserve.assert_called_once_with()
        budget.settle.assert_not_called()
        assert request.method == "POST" and str(request.url) == "https://api.deepseek.com/chat/completions"
        assert request.headers["authorization"] == "Bearer " + KEY
        assert request.headers["accept-encoding"] == "identity"
        assert request.extensions["timeout"]["connect"] == 4 and request.extensions["timeout"]["read"] == 12
        assert len(request.content) <= 1800 and KEY.encode() not in request.content
        data = json.loads(request.content)
        system, user = data.pop("messages")
        assert data == dict(model="deepseek-flash", thinking={"type": "disabled"}, stream=False,
                            max_tokens=200, response_format={"type": "json_object"})
        assert system["role"] == "system" and "JSON" in system["content"]
        assert user == {"role": "user", "content": _request(ctx).decode()}
        return httpx.Response(200, json=envelope(expected))

    budget.reserve.side_effect = budget.settle.side_effect = outside_event_loop
    network.side_effect = respond
    target = DeepSeekTransport(KEY, budget)
    reply = await ProviderAdapter(target, max_output_tokens=200).generate(ctx)
    assert reply == expected
    checked_candidate(ctx, reply)
    network.assert_awaited_once()
    budget.settle.assert_called_once_with(12, prompt_tokens=221, completion_tokens=116,
                                          cached_tokens=18, status="success")
    assert KEY not in repr(target) + caplog.text and PRIVATE not in str(reply) + caplog.text


@pytest.mark.parametrize("question, candidate", [
    ("你可以根据过去10期中奖走势为我生成一期吗", {"reds": [2, 5, 8, 14, 24, 32], "blue": 6}),
    ("选号能从历史次数看出什么？", None),
])
async def test_question_uses_its_own_prompt_and_only_local_statistics(network, budget, caplog, question, candidate):
    ctx = replace(context("suggest"), action="ask", question=question)
    answer = "兼顾不同区间的号码。" if candidate else "历史次数仅描述所选范围。"
    raw = dict(answer=answer, candidate=candidate)
    network.return_value = httpx.Response(200, json=envelope(raw))
    reply = await ProviderAdapter(DeepSeekTransport(KEY, budget)).generate(ctx)
    assert reply == raw | {"statistics": ctx.frequencies().model_dump()}
    network.assert_awaited_once()
    system, user = json.loads(network.await_args.args[0].content)["messages"]
    assert system == {"role": "system", "content": deepseek_transport.QUESTION_PROMPT}
    assert "JSON" in system["content"] and question not in system["content"]
    assert user == {"role": "user", "content": _request(ctx).decode()}
    assert question not in caplog.text and answer not in caplog.text
    budget.reserve.assert_called_once()
    budget.settle.assert_called_once_with(12, prompt_tokens=221, completion_tokens=116,
                                          cached_tokens=18, status="success")


async def test_only_bounded_followup_data_is_accepted_before_reservation(network, budget):
    ctx = replace(context("suggest"), action="ask", question="上次是怎么选的？")
    data = json.loads(_request(ctx))
    previous = {"answer": "间隔不同的红球。", "candidate": None}
    target = DeepSeekTransport(KEY, budget)
    for change in (
        {"editing": False}, {"previous": previous}, {"previous": previous, "editing": 1},
        {"previous": previous, "editing": True}, {"previous": [previous], "editing": False},
        {"previous": previous | {"token": PRIVATE}, "editing": False},
        {"previous": previous | {"answer": "问" * 97}, "editing": False},
        {"previous": previous | {"answer": "test@example.org"}, "editing": False},
        {"previous": previous | {"candidate": {"reds": [1], "blue": 3}}, "editing": False},
    ):
        with pytest.raises(Declined):
            await target(_encode(data | change), max_output_tokens=512)
    network.assert_not_awaited()
    budget.reserve.assert_not_called()


async def test_question_checks_before_reservation_even_if_adapter_is_bypassed(network, budget, monkeypatch):
    ctx = replace(context("suggest"), action="ask", question="如何看待走势？")
    data = json.loads(_request(ctx))
    transport = DeepSeekTransport(KEY, budget)
    for altered in ({"question": ""}, {"question": 42}, {"question": "我" * 257}, {"question": "test@example.org"},
                    {"history": []}, {"action": "suggest"}, {"question": " 如何看待走势？"}):
        with pytest.raises(Declined):
            await transport(_encode(data | altered), max_output_tokens=512)
    monkeypatch.setattr(deepseek_transport, "QUESTION_PROMPT", "问" * 670)
    with pytest.raises(Declined):
        await transport(_request(ctx), max_output_tokens=512)
    network.assert_not_awaited()
    budget.reserve.assert_not_called()


@pytest.mark.parametrize("raw", [
    {"answer": "不包含候选字段。"},
    {"answer": "答复", "candidate": None, "statistics": {}},
    {"answer": "红球05开出999次。", "candidate": None},
    {"answer": "不含锁定号码", "candidate": {"reds": [2, 5, 7, 14, 24, 32], "blue": 6}},
    {"answer": "包含排除号码", "candidate": {"reds": [2, 5, 8, 14, 24, 32], "blue": 4}},
    {"answer": "https://example.org", "candidate": None},
])
async def test_question_rejects_untrusted_content_without_refunding_known_usage(network, budget, raw):
    ctx = replace(context("suggest"), action="ask", question="帮我选号")
    network.return_value = httpx.Response(200, json=envelope(raw))
    reply = await ProviderAdapter(DeepSeekTransport(KEY, budget)).generate(ctx)
    assert reply is None
    budget.settle.assert_called_once_with(12, prompt_tokens=221, completion_tokens=116,
                                          cached_tokens=18, status="failed")


async def test_fail_closed_before_reservation(network, budget, monkeypatch):
    for invalid in ("", None, "bad\r\nheader", "two words"):
        with pytest.raises(ValueError):
            DeepSeekTransport(invalid, budget)
    transport = DeepSeekTransport(KEY, budget)
    body = _request(context())
    data = json.loads(body)
    cases = [b" " * 1801, b"\xff", b"[]", b'{"action":"suggest",' + body[1:],
             _encode(data | {"message": PRIVATE}), _encode(data | {"variant": True}),
             _encode(data | {"action": "analyze"}), _encode(data | {"action": "other"}),
             _encode(data | {"required_reds": [PRIVATE]}), _encode(data | {"required_reds": [3]}),
             _encode(data | {"statistics": data["statistics"] | {"sample_size": 7}})]
    for raw, cap in [(b, 512) for b in cases] + [(body, n) for n in (513, 0, 0.5, True)]:
        with pytest.raises(Declined) as caught:
            await transport(raw, max_output_tokens=cap)
        assert caught.value.report_reason == "INPUT_LIMIT" and caught.value.__context__ is None
    monkeypatch.setattr(deepseek_transport, "PROMPT", "字" * 600)
    with pytest.raises(Declined):
        await transport(body, max_output_tokens=512)
    budget.reserve.assert_not_called()
    network.assert_not_awaited()


@pytest.mark.parametrize("failure, reason", [
    (BudgetError("BUDGET_EXHAUSTED"), "BUDGET_EXHAUSTED"),
    (BudgetError("BUDGET_UNAVAILABLE"), "QUOTA_UNAVAILABLE"),
    (RuntimeError(PRIVATE), "QUOTA_UNAVAILABLE"),
])
async def test_no_request_if_reservation_fails(network, budget, failure, reason):
    budget.reserve.side_effect = failure
    with pytest.raises(Declined) as caught:
        await DeepSeekTransport(KEY, budget)(_request(context()), max_output_tokens=512)
    assert caught.value.report_reason == reason and caught.value.__context__ is None
    network.assert_not_awaited()
    budget.settle.assert_not_called()


@pytest.mark.parametrize("status, reason", [(401, "PROVIDER_AUTH"), (402, "PROVIDER_BALANCE")])
async def test_explicit_rejections_record_zero_usage(network, budget, status, reason):
    network.return_value = httpx.Response(status, text=PRIVATE)
    with pytest.raises(Declined) as caught:
        await DeepSeekTransport(KEY, budget)(_request(context()), max_output_tokens=512)
    assert caught.value.report_reason == reason and caught.value.__context__ is None
    assert PRIVATE not in str(caught.value)
    budget.settle.assert_called_once_with(12, prompt_tokens=0, completion_tokens=0, cached_tokens=0, status="rejected")


@pytest.mark.parametrize("fault", ["miscount", "invalid", "truncated", "extra", "duplicate", "oversize", "malformed"])
async def test_unusable_content_is_discarded_but_known_usage_is_charged(network, budget, fault):
    ctx = context()
    fixture = MockAdapter(fault if fault in ("miscount", "invalid") else "ok")
    raw = await fixture.generate(ctx)
    answer = envelope(raw)
    choice = answer["choices"][0]
    if fault == "truncated":
        choice["finish_reason"] = "length"
    elif fault == "extra":
        choice["message"]["content"] = json.dumps(raw | {"note": PRIVATE})
    elif fault == "duplicate":
        choice["message"]["content"] = '{"candidate":null,' + json.dumps(raw)[1:]
    elif fault == "oversize":
        choice["message"]["content"] += " " * 4096
    elif fault == "malformed":
        choice["message"]["content"] = PRIVATE
    network.return_value = httpx.Response(200, json=answer)
    reply = await DeepSeekTransport(KEY, budget)(_request(ctx), max_output_tokens=512)
    assert reply.body == b"" and reply.output_tokens == 116
    budget.settle.assert_called_once_with(12, prompt_tokens=221, completion_tokens=116,
                                          cached_tokens=18, status="failed")


@pytest.mark.parametrize("prompt, completion", [(2049, 100), (101, 513), (101, 0)])
async def test_actual_counts_survive_excess_or_empty_generation(network, budget, prompt, completion):
    ctx = context()
    data = envelope(await MockAdapter().generate(ctx))
    data["usage"] = dict(prompt_tokens=prompt, completion_tokens=completion)
    network.return_value = httpx.Response(200, json=data)
    reply = await DeepSeekTransport(KEY, budget)(_request(ctx), max_output_tokens=512)
    assert reply.body == b""
    budget.settle.assert_called_once_with(12, prompt_tokens=prompt, completion_tokens=completion,
                                          cached_tokens=0, status="failed")


@pytest.mark.parametrize("response", [
    httpx.Response(307, headers={"Location": "https://other.invalid/"}),
    httpx.Response(429), httpx.Response(500, text=PRIVATE), httpx.Response(200, content=b"\xff"),
    httpx.Response(200, json={"model": "different", "usage": USAGE}),
    *[httpx.Response(200, json={"model": "deepseek-flash", "usage": usage})
      for usage in ({}, USAGE | {"total_tokens": 1}, USAGE | {"completion_tokens": True},
                    USAGE | {"prompt_cache_hit_tokens": 11}, USAGE | {"prompt_cache_miss_tokens": -1})],
])
async def test_unknown_usage_keeps_receipt_pending_without_retry(network, budget, response):
    network.return_value = response
    with pytest.raises(RuntimeError) as caught:
        await DeepSeekTransport(KEY, budget)(_request(context()), max_output_tokens=512)
    assert caught.value.__context__ is None and PRIVATE not in str(caught.value)
    network.assert_awaited_once()
    budget.settle.assert_not_called()


async def test_oversized_wire_reply_is_closed_before_reading_more(network, budget):
    class Oversize(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b" " * MAX_RESPONSE_BYTES
            yield b" "
            pytest.fail("read past response limit")

    response = httpx.Response(200, stream=Oversize())
    network.return_value = response
    with pytest.raises(RuntimeError):
        await DeepSeekTransport(KEY, budget)(_request(context()), max_output_tokens=512)
    assert response.is_closed
    budget.settle.assert_not_called()


@pytest.mark.parametrize("failure, expected", [(httpx.ReadTimeout(PRIVATE), TimeoutError),
                                               (httpx.ConnectError(KEY), RuntimeError)])
async def test_transport_errors_are_sanitized(network, budget, failure, expected, caplog):
    network.side_effect = failure
    with pytest.raises(expected) as caught:
        await DeepSeekTransport(KEY, budget)(_request(context()), max_output_tokens=512)
    assert caught.value.__context__ is None
    assert all(value not in str(caught.value) + caplog.text for value in (KEY, PRIVATE))
    network.assert_awaited_once()
    budget.settle.assert_not_called()


async def test_settlement_failure_blocks_delivery(network, budget):
    ctx = context()
    network.return_value = httpx.Response(200, json=envelope(await MockAdapter().generate(ctx)))
    budget.settle.side_effect = RuntimeError(PRIVATE)
    with pytest.raises(RuntimeError) as caught:
        await DeepSeekTransport(KEY, budget)(_request(ctx), max_output_tokens=512)
    assert caught.value.__context__ is None and PRIVATE not in str(caught.value)
    budget.settle.assert_called_once()


async def test_cancellation_preserves_real_local_reservation(network, tmp_path, monkeypatch):
    monkeypatch.setattr(deepseek_budget, "DB_PATH", tmp_path / "trial.sqlite3")
    entered = asyncio.Event()

    async def blocked(request):
        entered.set()
        await asyncio.Event().wait()

    network.side_effect = blocked
    ledger = DeepSeekBudget()
    task = asyncio.create_task(DeepSeekTransport(KEY, ledger)(_request(context()), max_output_tokens=512))
    await asyncio.wait_for(entered.wait(), timeout=5)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    totals = ledger.snapshot()
    assert totals["pending"] == totals["attempts"] == 1
    assert totals["held_micro_cny"] == deepseek_budget.RESERVE_MICRO_CNY
