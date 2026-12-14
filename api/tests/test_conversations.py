"""I04 account-only delivery. The PostgreSQL rehearsal covers actual transactions and RLS."""

import asyncio
import logging
import secrets
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch
from uuid import UUID, uuid4

import httpx
import pytest

from app.account_rollout import AccountRollout
from app.assistant_models import MockAdapter
from app.assistant_quota import MemoryLedger, Policy, QuotaService
from app.assistant_runtime import AssistantRuntime
from app.auth import AuthService
from app.auth_store import Identity
from app.conversation_models import ConversationInput, ConversationSummary, ConversationTurn
from app.conversation_store import ConversationStore, read_turn, unavailable
from app.main import create_app
from app.service import ApiError
from app.sheet_store import SheetStore
from app.source import sample_feed

pytestmark = pytest.mark.anyio
ORIGIN = "https://trial.example"
ROOT = "me/conversations"
QUOTA, SEND = ROOT + "/quota", ROOT + "/suggest"
GRANT = ROOT + "/temporary-memory"
USER = Identity(uuid4(), "alice@example.invalid")
EMPTY = {"reds": [], "blue": None}
PICK = {"reds": [8, 16], "blue": None}
DRAFT = dict(pick=PICK, locked=EMPTY, excluded=dict(reds=[13], blues=[8]))
DATA = dict(issue="2026142", generation=1, from_issue="2026132", to_issue="2026141",
            draft_version=5, action="complete", draft=DRAFT)
NEW = dict(mode="ordinary", suggestion=DATA, conversation_id=None, base_version=0)
TEMP = NEW | {"mode": "temporary"}
CHAT = ConversationSummary(id=uuid4(), title="示例", version=3, updated_at=datetime.now(timezone.utc))
DETAIL = ROOT + "/" + str(CHAT.id)
RESUME = NEW | dict(conversation_id=str(CHAT.id), base_version=3)


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
async def trial():
    auth = AuthService(store=Mock(), deliver=Mock(), secret=secrets.token_bytes(32), origin=ORIGIN)
    sheets = Mock(spec=SheetStore)
    sheets.payload_mac.return_value = b"x" * 32
    gate = AccountRollout("write")
    adapter = AsyncMock()
    adapter.generate.side_effect = MockAdapter().generate
    runtime = AssistantRuntime(adapter, enabled=True, timeout_seconds=8)
    meter = QuotaService(MemoryLedger(), Policy(guest_limit=2))
    app = create_app(sample_feed("before"), auth=auth, sheets=sheets, rollout=gate, conversations=True,
                     assistant=runtime, quota=meter)
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=ORIGIN + "/api/v1/"
    ) as http:
        token = secrets.token_urlsafe(32)
        auth.store.session.side_effect = {token: USER}.get
        http.cookies.set(auth.session_name, token)
        csrf = (await http.get("session")).json()["csrf"]
        http.headers.update({"X-CSRF-Token": csrf, "Origin": ORIGIN})
        yield SimpleNamespace(auth=auth, sheets=sheets, gate=gate, runtime=runtime, adapter=adapter,
                              http=http, meter=meter)


def body(response, status=200):
    assert response.status_code == status, response.text
    assert response.headers["cache-control"] == "no-store" and "set-cookie" not in response.headers
    assert USER.email not in response.text and str(USER.user_id) not in response.text
    result = response.json()
    assert response.headers["x-request-id"] == result["request_id"]
    assert UUID(result["request_id"]).version == 4
    return result


def error(response, status, code):
    data = body(response, status)
    assert set(data) == {"request_id", "error"} and data["error"]["code"] == code


async def send(http, data=NEW, key=None):
    return await http.post(SEND, json=data, headers={"Idempotency-Key": str(key or uuid4())})


async def test_routes_require_opt_in_and_all_three_services(trial):
    services = dict(auth=trial.auth, sheets=trial.sheets, assistant=trial.runtime)
    for missing in services:
        with pytest.raises(ValueError):
            create_app(conversations=True, **(services | {missing: None}))
    app = create_app(**services)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=ORIGIN + "/api/v1/") as http:
        error(await http.get(ROOT), 404, "NOT_FOUND")
        error(await send(http), 404, "NOT_FOUND")
        for method in ("POST", "DELETE"):
            error(await http.request(method, GRANT, json={}), 404, "NOT_FOUND")
    error(await trial.http.get("assistant/quota"), 404, "NOT_FOUND")
    error(await trial.http.post("assistant/suggest", json=DATA), 404, "NOT_FOUND")


@pytest.mark.parametrize("stage", ["off", "login", "import"])
async def test_every_operation_requires_write_stage_even_before_validation(trial, stage):
    trial.gate.set_stage(stage)
    trial.auth.store.session.reset_mock()
    for method, route in [("GET", ROOT), ("GET", QUOTA), ("POST", SEND), ("GET", DETAIL), ("DELETE", DETAIL),
                          ("POST", GRANT), ("DELETE", GRANT)]:
        error(await trial.http.request(method, route), 503, "ACCOUNT_PAUSED")
    trial.auth.store.session.assert_not_called()
    assert not trial.sheets.mock_calls


async def test_all_endpoints_require_verified_session_and_csrf_even_for_private_reads(trial):
    http = trial.http
    for action in ("wrong-origin", "no-csrf", "no-session"):
        if action == "wrong-origin":
            http.headers["Origin"] = "https://another.example"
        else:
            http.headers["Origin"] = ORIGIN
            http.headers["X-CSRF-Token"] = (await http.get("session")).json()["csrf"]
            if action == "no-csrf":
                del http.headers["X-CSRF-Token"]
            else:
                http.cookies.clear()
            for path in ROOT, DETAIL, QUOTA:
                error(await http.get(path), 403, "SESSION_CHANGED")
        error(await http.delete(DETAIL + "?version=3"), 403, "SESSION_CHANGED")
        error(await http.post(GRANT, json={}), 403, "SESSION_CHANGED")
        error(await http.request("DELETE", GRANT, json={"temporary_grant": str(uuid4())}), 403, "SESSION_CHANGED")
        error(await send(http), 403, "SESSION_CHANGED")
        error(await send(http, TEMP), 403, "SESSION_CHANGED")
    assert not trial.sheets.mock_calls


async def test_rejects_identity_free_text_memory_import_replay_and_ambiguous_scope(trial, caplog):
    caplog.set_level(logging.INFO, logger="app.assistant_http")
    secret = "生日 1998-08-16"
    http = trial.http
    for changes in [
        {"mode": "guest"}, {"mode": "temporary", "conversation_id": str(CHAT.id), "base_version": 3},
        {"conversation_id": str(CHAT.id)}, {"base_version": 3}, {"base_version": False},
        {"user_id": str(USER.user_id)}, {"memory_enabled": True}, {"replay": True}, {"cards": []},
        {"suggestion": DATA | {"message": secret}}, {"suggestion": DATA | {"action": "analyze"}},
        {"suggestion": DATA | {"action": "suggest"}}, {"suggestion": DATA | {"draft": None}},
    ]:
        response = await send(http, NEW | changes)
        error(response, 422, "INVALID_QUERY")
        assert secret not in response.text
    assert secret not in caplog.text
    key = str(uuid4())
    for headers in ({}, {"Idempotency-Key": "bad"}, [("Idempotency-Key", key)] * 2):
        error(await http.post(SEND, json=NEW, headers=headers), 422, "INVALID_QUERY")
    for suffix in ["?offset=-1", "?offset=1&offset=2", "?offset=01", "?user_id=x"]:
        error(await http.get(ROOT + suffix), 422, "INVALID_QUERY")
    for suffix in ["", "?version=0", "?version=3&version=3", "?version=2&force=1"]:
        error(await http.delete(DETAIL + suffix), 422, "INVALID_QUERY")
    error(await http.get(DETAIL + "?before=0"), 422, "INVALID_QUERY")
    error(await http.get(QUOTA + "?limit=100"), 422, "INVALID_QUERY")
    trial.adapter.generate.assert_not_awaited()
    trial.sheets._transaction.assert_not_called()
    assert body(await http.get(QUOTA))["remaining"] == 2


async def test_ordinary_reply_delivers_only_verified_server_data_and_history_matches_owner(trial):
    http = trial.http
    after = CHAT.model_copy(update={"version": 4})
    with patch.object(ConversationStore, "check", autospec=True) as check, \
            patch.object(ConversationStore, "append", autospec=True, return_value=after) as append:
        result = body(await send(http, RESUME))
        assert result["conversation"] == after.model_dump(mode="json")
        assert result["request_id"] == result["result"]["request_id"]
        history, request, verified, _ = append.call_args.args
        assert history.user == USER.user_id
        check.assert_called_once_with(history, CHAT.id, 3)
        assert request == ConversationInput.model_validate(RESUME)
        assert verified.model_dump(mode="json") == result["result"]
        assert {8, 16}.issubset(verified.candidate.reds) and 13 not in verified.candidate.reds
    turn = ConversationTurn(version=4, label="保留已选并补齐", suggestion=request.suggestion, result=verified)
    prompt = (7, "user", turn.label, verified.issue, None)
    reply = (8, "assistant", verified.explanation, verified.issue, turn.model_dump_json())
    assert read_turn(prompt, reply, 4) == turn
    for changed in [(8, "user", *reply[2:]), (*reply[:3], "2026143", reply[4])]:
        with pytest.raises(ApiError):
            read_turn(prompt, changed, 4)
    with patch.object(ConversationStore, "recent", autospec=True,
                      return_value=dict(items=[after], next_offset=None)) as recent:
        assert body(await http.get(ROOT + "?offset=20"))["items"] == [result["conversation"]]
        recent.assert_called_once_with(history, 20)
    with patch.object(ConversationStore, "detail", autospec=True,
                      return_value=dict(conversation=after, turns=[turn], next_before=4)) as detail:
        assert body(await http.get(DETAIL))["turns"] == [turn.model_dump(mode="json")]
        detail.assert_called_once_with(history, CHAT.id, None)
    with patch.object(ConversationStore, "remove", autospec=True) as remove:
        assert body(await http.delete(DETAIL + "?version=4"))["id"] == str(CHAT.id)
        remove.assert_called_once_with(history, CHAT.id, 4)
    trial.sheets.write.assert_not_called()


async def test_temporary_turns_share_meter_but_never_use_history_or_account_records(trial):
    http = trial.http
    key = uuid4()
    first = body(await send(http, TEMP, key))
    assert first["conversation"] is None and first["result"]["candidate"]
    error(await send(http, NEW, key), 409, "REQUEST_COMPLETED")
    second = body(await send(http, TEMP | {"suggestion": DATA | {"variant": 1}}))
    assert second["conversation"] is None and second["result"]["candidate"] != first["result"]["candidate"]
    error(await send(http), 429, "QUOTA_EXHAUSTED")
    assert body(await http.get(QUOTA))["remaining"] == 0
    assert trial.adapter.generate.await_count == 2
    assert all(call[0] == "payload_mac" for call in trial.sheets.mock_calls)
    trial.sheets.payload_mac.assert_called_with(b"account-assistant-ledger", [str(USER.user_id)])


async def test_invalid_result_or_uncommitted_delivery_never_claims_saved_or_spends_personal_slot(trial):
    http = trial.http
    with patch.object(ConversationStore, "append", side_effect=unavailable()) as append:
        trial.adapter.generate.side_effect = MockAdapter("invalid").generate
        error(await send(http), 502, "INVALID_SUGGESTION")
        append.assert_not_called()
        trial.adapter.generate.side_effect = MockAdapter().generate
        error(await send(http), 503, "CONVERSATION_UNAVAILABLE")
        append.assert_called_once()
    assert body(await http.get(QUOTA))["remaining"] == 2
    assert trial.meter.usage(b"x" * 32).pending == 0


@pytest.mark.parametrize("transition", ["logout", "pause"])
async def test_temporary_delivery_rechecks_identity_after_generation(trial, transition):
    entered, release = asyncio.Event(), asyncio.Event()

    async def slow(context):
        entered.set()
        await release.wait()
        return await MockAdapter().generate(context)

    trial.adapter.generate.side_effect = slow
    task = asyncio.create_task(send(trial.http, TEMP))
    try:
        await asyncio.wait_for(entered.wait(), 4)
        if transition == "logout":
            trial.auth.store.session.side_effect = lambda _: None
        else:
            trial.runtime.set_enabled(False)
            trial.runtime.set_enabled(True)
    finally:
        release.set()
        response = await asyncio.wait_for(task, 4)
    if transition == "logout":
        error(response, 403, "SESSION_CHANGED")
    else:
        error(response, 503, "ASSISTANT_DISABLED")
    trial.sheets._transaction.assert_not_called()
