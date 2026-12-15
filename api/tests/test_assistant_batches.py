"""L06. Bounded batches, one reservation and immutable history. All provider I/O is intercepted."""

import json
from dataclasses import replace
from datetime import datetime, timezone
from unittest.mock import MagicMock
from uuid import uuid4

import httpx
import pytest
from pydantic import ValidationError
from starlette.requests import Request

from app.assistant_http import AssistantService
from app.assistant_models import Candidate, SuggestionInput, checked_candidate, prepare
from app.assistant_provider import _encode, _request, local_adapter
from app.assistant_quota import MemoryLedger, Policy, QuotaService
from app.assistant_references import ReplySigner
from app.conversation_models import ConversationInput
from app.conversation_store import ConversationStore, LABELS, read_turn
from app.deepseek_budget import DeepSeekBudget
from app.deepseek_transport import _prepare, _validated
from app.deepseek_trial import live_runtime
from app.preference_models import Preference, apply_preferences
from app.service import ApiError
from tests.test_assistant_analysis import ADVANCED, history
from tests.test_assistant_questions import PICK
from tests.test_conversations import DATA, NEW
from tests.test_deepseek_transport import envelope
from tests.test_deepseek_trial import ORIGIN, anyio_backend, offline

QUESTION = ADVANCED | dict(count=2, message="根据最近十期推荐两注")
ALT = PICK | dict(reds=[2, 3, 4, 5, 6, 7])
ANSWER = "兼顾不同区间的号码。"
REPLY = dict(candidate=None, candidates=[PICK, ALT], answer=ANSWER)
PREFS = [Preference(color="blue", num=6, choice="keep"), Preference(color="red", num=10, choice="exclude")]


@pytest.mark.parametrize("count", [True, False, 0, 1, -2, 6, 2.0, "2", [], {}])
def test_strict_batch_count(count):
    with pytest.raises(ValidationError):
        SuggestionInput.model_validate(QUESTION | dict(count=count))


def test_batch_never_consumes_a_reference_or_memory_with_question():
    ref = {k: QUESTION[k] for k in ("issue", "generation", "from_issue", "to_issue")}
    ref.update(answer=ANSWER, candidate=PICK, token="0" * 64)
    quoted = QUESTION | dict(reference=ref, reference_consent=True)
    for invalid in (quoted, quoted | dict(edit=dict(color="red", remove=3)),
                    QUESTION | dict(question_consent=False), DATA | dict(action="analyze", count=3),
                    DATA | dict(draft=None, count=3)):
        with pytest.raises(ValidationError):
            SuggestionInput.model_validate(invalid)
    with pytest.raises(ValidationError):
        ConversationInput.model_validate(NEW | dict(suggestion=QUESTION, memory_version=1))


@pytest.mark.parametrize("count", [2, 3, 4, 5])
@pytest.mark.parametrize("action", ["complete", "suggest"])
@pytest.mark.anyio
async def test_mock_produces_whole_batch_in_one_call_and_preserves_order(count, action):
    data = SuggestionInput.model_validate(DATA | dict(action=action, count=count, variant=99))
    original = prepare(history(), data)
    effective, use = apply_preferences(data, 1, PREFS, False)
    assert len(use.applied) == 2 and not use.skipped
    ctx = prepare(history(), effective)
    raw = await local_adapter().generate(ctx)
    picks = checked_candidate(ctx, raw)
    assert raw["candidate"] is None and len(picks) == count
    assert len({(*p.reds, p.blue) for p in picks}) == count
    assert [p.model_dump() for p in picks] == raw["candidates"]
    assert all(p.blue == 6 and 10 not in p.reds and 13 not in p.reds for p in picks)
    if action == "complete":
        assert all({8, 16} <= set(p.reds) for p in picks)
    assert prepare(history(), data) == original


@pytest.mark.anyio
async def test_blue_alone_can_distinguish_otherwise_identical_tickets():
    pick = {"reds": list(range(28, 34)), "blue": None}
    draft = dict(pick=pick, locked=pick, excluded=dict(reds=list(range(1, 28)), blues=list(range(1, 12))))
    data = SuggestionInput.model_validate(DATA | dict(draft=draft, count=5, variant=98))
    ctx = prepare(history(), data)
    assert ctx.combinations() == 5
    assert _prepare(_request(ctx), 512)[0] == ctx
    picks = checked_candidate(ctx, await local_adapter().generate(ctx))
    assert {p.blue for p in picks} == set(range(12, 17)) and all(p.reds == pick["reds"] for p in picks)
    reduced = data.model_dump()
    reduced["draft"]["excluded"]["blues"].append(12)
    with pytest.raises(ApiError, match="INSUFFICIENT_COMBINATIONS"):
        prepare(history(), SuggestionInput.model_validate(reduced))
    with pytest.raises(ValueError):
        _prepare(_request(replace(ctx, excluded_blues=tuple(range(1, 13)))), 512)


@pytest.mark.parametrize("changes", [
    dict(candidate=PICK), dict(candidates=None), dict(candidates=[]), dict(candidates=[PICK]),
    dict(candidates=[PICK, PICK]), dict(candidates=[PICK, ALT, ALT]), dict(candidates=[PICK, None]),
    dict(candidates=[PICK, Candidate.model_construct(reds=[2], blue=7)]),
    dict(candidates=[PICK, ALT | {"reds": [1, 3, 4, 5, 6, 7]}]),
    dict(candidates=[PICK, ALT | {"reds": [2, 3, 4, 5, 6, 10]}]),
    dict(candidates=[PICK, ALT | {"reds": [2, 3, 4, 6, 5, 7]}]),
    dict(candidates=[PICK, ALT | {"reds": [2, 3, 4, 5, 6, 34]}]),
    dict(candidates=[PICK, ALT | {"reds": [2, 3, 4, 5, 6, 6]}]),
    dict(candidates=[PICK, ALT | {"blue": 6}]), dict(candidates=[PICK, ALT | {"blue": True}]),
    dict(candidates=[PICK, ALT | {"blue": 9}]), dict(candidates=[PICK, ALT | {"save": True}]),
    dict(answer="红球02开出999次"), dict(answer="保证中奖"), dict(answer="平均和值为9。"),
    dict(statistics={}), dict(reference=None), dict(count=2), dict(action="save"),
])
def test_one_bad_item_or_statement_invalidates_entire_batch(changes):
    ctx = prepare(history(), SuggestionInput.model_validate(QUESTION))
    valid = dict(REPLY, statistics=ctx.frequencies().model_dump())
    assert [p.model_dump() for p in checked_candidate(ctx, valid)] == [PICK, ALT]
    with pytest.raises(ApiError, match="INVALID_SUGGESTION"):
        checked_candidate(ctx, valid | changes)


def test_single_request_wire_and_result_remain_single():
    data = SuggestionInput.model_validate(QUESTION | dict(count=None))
    ctx = prepare(history(), data)
    assert "count" not in data.model_dump() and "count" not in json.loads(_request(ctx))
    for cards in (None, [PICK, ALT]):
        with pytest.raises(ApiError, match="INVALID_SUGGESTION"):
            checked_candidate(ctx, dict(REPLY, statistics=ctx.frequencies().model_dump(), candidates=cards))


def test_canonical_batch_transport_rechecks_count_and_reference_before_reserve():
    ctx = prepare(history(), SuggestionInput.model_validate(QUESTION))
    payload = json.loads(_request(ctx))
    for invalid in ({"count": 1}, {"count": "2"}, {"count": True}, {"count": 6},
                    {"editing": False, "previous": dict(answer=ANSWER, candidate=PICK)}):
        with pytest.raises(ValueError):
            _prepare(_encode(payload | invalid), 512)


@pytest.mark.parametrize("action", ["complete", "suggest"])
@pytest.mark.anyio
async def test_structured_batch_never_asks_model_to_copy_or_change_statistics(action):
    data = SuggestionInput.model_validate(DATA | dict(action=action, count=5))
    ctx = prepare(history(), data)
    raw = await local_adapter().generate(ctx)
    stats = raw.pop("statistics")
    assert json.loads(_validated(ctx, envelope(raw))) == raw | {"statistics": stats}
    for extra in ({"statistics": stats}, {"answer": ANSWER}, {"operation": "save"}):
        assert not _validated(ctx, envelope(raw | extra))


def service_request(*, personal=True, source="snapshot"):
    view = history()
    meter = QuotaService(MemoryLedger(), Policy(None, None, reserve_units=1))
    service = AssistantService(live_runtime(), lambda: (view, False), source, meter)
    key = str(uuid4())
    request = Request(dict(type="http", path="/", scheme="http", query_string=b"", headers=[
        (b"idempotency-key", key.encode()), (b"origin", ORIGIN.encode()), (b"host", ORIGIN[7:].encode()),
    ], state=dict(request_id=uuid4(), live_personal=personal)))
    return service, request, key


@pytest.mark.anyio
@pytest.mark.parametrize("personal,source", [(False, "snapshot"), (True, "sample"), (False, "sample")])
async def test_non_personal_or_sample_servers_reject_before_reservation(offline, personal, source):
    service, request, key = service_request(personal=personal, source=source)
    with pytest.raises(ApiError, match="INVALID_QUERY"):
        async with service.suggest(request, SuggestionInput.model_validate(QUESTION), bytes(32), key):
            pytest.fail("unexpected delivery")
    assert service.meter.totals(service.meter.today()).charged_units == 0
    assert not DeepSeekBudget().snapshot()["attempts"]
    offline.assert_not_called()


@pytest.mark.anyio
async def test_too_many_preference_constraints_never_charge_or_retry(offline):
    service, request, key = service_request()
    data = SuggestionInput.model_validate(DATA | dict(provider_consent="deepseek", count=3))
    items = PREFS + [Preference(color="red", num=n, choice="keep") for n in (2, 4, 6, 9)]
    merged, _ = apply_preferences(data, 4, items, True)
    with pytest.raises(ApiError, match="INSUFFICIENT_COMBINATIONS") as caught:
        async with service.suggest(request, merged, bytes(32), key):
            pytest.fail("unexpected delivery")
    assert caught.value.status == 409
    assert service.meter.totals(service.meter.today()).failed == 0
    assert not DeepSeekBudget().snapshot()["attempts"]
    offline.assert_not_called()


@pytest.mark.anyio
@pytest.mark.parametrize("changes", [dict(candidates=[PICK, PICK]), dict(statistics={}), dict(candidate=PICK)])
async def test_malformed_model_batch_costs_one_attempt_and_cannot_be_replayed(offline, changes):
    service, request, key = service_request()
    data = SuggestionInput.model_validate(QUESTION)
    offline.side_effect = [httpx.Response(200, json=envelope(REPLY | changes))]
    for code in ("INVALID_SUGGESTION", "REQUEST_FAILED"):
        with pytest.raises(ApiError, match=code):
            async with service.suggest(request, data, bytes(32), key):
                pytest.fail("unexpected delivery")
    ledger = DeepSeekBudget().snapshot()
    assert ledger["attempts"] == ledger["failed"] == offline.call_count == 1


@pytest.mark.anyio
@pytest.mark.parametrize("action", ["complete", "suggest", "ask"])
async def test_one_attempt_freezes_every_pick_without_question_or_permission(offline, action, caplog):
    service, request, key = service_request()
    draft = DATA["draft"]
    if action == "suggest":
        draft = draft | dict(pick=draft["locked"])
    suggestion = QUESTION if action == "ask" else DATA | dict(action=action, draft=draft,
                                                              count=5, provider_consent="deepseek")
    use = None
    data = ConversationInput.model_validate(NEW | dict(suggestion=suggestion, memory_version=None if action == "ask" else 3))
    effective = data.suggestion
    if action == "ask":
        expected = REPLY
    else:
        effective, use = apply_preferences(effective, 3, PREFS, False)
        ctx = prepare(history(), effective)
        expected = await local_adapter().generate(ctx)
        expected.pop("statistics")
    offline.side_effect = [httpx.Response(200, json=envelope(expected))]
    async with service.suggest(request, effective, bytes(32), key) as result:
        assert not result.simulated and result.candidate is None
        assert result.statistics == prepare(history(), effective).frequencies()
        assert [p.model_dump() for p in result.candidates] == expected["candidates"]
        ReplySigner().attach(result, "ordinary:test", bytes(32), 1)
        assert result.reference is None
    assert service.meter.totals(service.meter.today()).success == 1
    assert DeepSeekBudget().snapshot()["attempts"] == offline.call_count == 1
    system, user = json.loads(offline.call_args.args[0].content)["messages"]
    wire = json.loads(user["content"])
    assert "candidates" in system["content"] and wire["count"] == effective.count
    assert not set(wire).intersection({"issue", "memory", "draft", "reference", "previous"})
    assert QUESTION["message"] not in caplog.text + system["content"]
    assert ("question" in wire) == (action == "ask")

    store = MagicMock()
    conn = store._transaction.return_value.__enter__.return_value
    rows = [(uuid4(), "第1期", 1, datetime.now(timezone.utc))]
    if use:
        rows.append((True, use.version))
    conn.execute.return_value.fetchone.side_effect = [*rows, (1, True)]
    ConversationStore(store, uuid4()).append(data, result, lambda: None, memory=use)
    raw = conn.execute.call_args.args[1][-1]
    assert "consent" not in raw and QUESTION["message"] not in raw

    def read(content):
        return read_turn((1, "user", LABELS[action], result.issue),
                         (2, "assistant", result.explanation, result.issue, content), 1)

    turn = read(raw)
    assert turn.result == result and turn.memory == use and turn.suggestion.count == effective.count
    tampered = json.loads(raw)
    tampered["result"]["candidates"][-1]["blue"] = 1
    with pytest.raises(ApiError):
        read(json.dumps(tampered))
    for override in (dict(candidates=None), dict(candidate=expected["candidates"][0]),
                     dict(candidates=expected["candidates"][:-1]), dict(source="sample")):
        broken = json.loads(raw)
        broken["result"].update(override)
        with pytest.raises((ApiError, ValidationError)):
            read(json.dumps(broken))
