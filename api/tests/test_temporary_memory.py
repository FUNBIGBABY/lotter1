"""I06 read-only grants for a single temporary chat, including races at the meter and adapter."""

import asyncio
import logging
import secrets
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import Mock, patch
from uuid import UUID, uuid4

import pytest

from app.auth_store import Identity
from app.sheet_store import SheetError
from app.temporary_memory import LIFETIME, TemporaryGrants, owner_digest
from tests.test_conversations import (DATA, DRAFT, EMPTY, GRANT, NEW, QUOTA, TEMP, USER, anyio_backend,
                                      body, error, send, trial)
from tests.test_preferences import PREFS, rule

pytestmark = pytest.mark.anyio
INVALID = "MEMORY_GRANT_INVALID"
TURN = TEMP | {"suggestion": DATA | {"draft": DRAFT | {"pick": EMPTY}}}


@pytest.fixture
def settings(trial):
    # Only two reads are legal. Reject any attempt to update settings, rules or history.
    state = SimpleNamespace(enabled=True, version=2, reads=0)

    def read(query, values):
        assert values == (USER.user_id,)
        if "FROM shicai.app_user" in query:
            assert "FOR SHARE" in query
            return Mock(fetchone=lambda: (state.enabled, state.version))
        assert query.startswith("SELECT color, num, choice FROM shicai.preference")
        assert state.enabled
        state.reads += 1
        return [("red", 16, "keep")]

    trial.sheets._transaction.return_value = nullcontext(SimpleNamespace(execute=read))
    return state


async def grant(http):
    response = body(await http.post(GRANT, json={}))
    assert response["enabled"] and response["items"] == [rule(16)]
    assert UUID(response["temporary_grant"]).version == 4
    assert 0 < response["expires_in"] <= LIFETIME
    return {"temporary_grant": response["temporary_grant"]}


async def revoke(http, token):
    response = body(await http.request("DELETE", GRANT, json=token))
    assert set(response) == {"request_id", "revoked"} and response["revoked"] is True


@pytest.mark.parametrize("payload", [
    {"temporary_grant": None}, {"temporary_grant": True}, {"temporary_grant": "invalid"},
    {"temporary_grant": str(UUID(int=0))}, {"temporary_grant": str(uuid4()), "items": []},
    {"enabled": True}, {"memory_version": 2}, {"user_id": str(USER.user_id)}, {"items": [rule(8)]},
])
async def test_only_an_empty_object_or_single_existing_grant_is_accepted(trial, payload):
    for method in ("POST", "DELETE"):
        error(await trial.http.request(method, GRANT, json=payload), 422, "INVALID_QUERY")
    trial.sheets._transaction.assert_not_called()


async def test_wrong_scope_and_unknown_grant_never_query_rules_or_spend_quota(trial):
    http = trial.http
    token = {"temporary_grant": str(uuid4())}
    pair = token | {"memory_version": 2}
    error(await http.post(GRANT + "?start=1", json={}), 422, "INVALID_QUERY")
    error(await http.post(GRANT), 422, "INVALID_QUERY")
    error(await http.request("DELETE", GRANT, json={}), 422, "INVALID_QUERY")
    error(await http.post(GRANT, json=token), 409, INVALID)
    error(await http.put(PREFS, json=token | {"base_version": 2, "items": []}), 422, "INVALID_QUERY")
    for payload in (TURN | token, TURN | {"memory_version": 2}, NEW | pair, NEW | token,
                    TURN | pair | {"suggestion": DATA | {"action": "analyze", "draft": None}}):
        error(await send(http, payload), 422, "INVALID_QUERY")
    error(await send(http, TURN | pair), 409, INVALID)
    trial.sheets._transaction.assert_not_called()
    trial.adapter.generate.assert_not_awaited()
    assert body(await http.get(QUOTA))["remaining"] == 2


async def test_opt_in_reads_versioned_rules_without_writing_or_automatically_authorizing_other_turns(
        trial, settings, caplog):
    caplog.set_level(logging.INFO, logger="app.assistant_http")
    http = trial.http
    token = await grant(http)
    assert body(await send(http, TURN))["memory"] is None
    assert settings.reads == 1
    error(await send(http, TURN | token | {"memory_version": 3}), 409, INVALID)
    assert settings.reads == 1
    reply = body(await send(http, TEMP | token | {"memory_version": 2}))
    assert reply["conversation"] is None
    assert reply["memory"] == {"version": 2, "applied": [rule(16)], "skipped": []}
    assert trial.adapter.generate.await_args.args[0].required_reds == (8, 16)
    assert settings.reads == 2
    assert token["temporary_grant"] not in caplog.text and token["temporary_grant"] not in str(reply)
    assert body(await http.post(GRANT, json=token))["items"] == [rule(16)]
    await revoke(http, token)
    assert body(await http.get(PREFS))["version"] == 2
    trial.sheets.write.assert_not_called()


async def test_disabled_or_changed_settings_require_new_consent_before_reading_again(trial, settings):
    http = trial.http
    settings.enabled = False
    error(await http.post(GRANT, json={}), 409, "MEMORY_DISABLED")
    assert settings.reads == 0
    settings.enabled = True
    token = await grant(http)
    for enabled, code in [(False, "MEMORY_DISABLED"), (True, "MEMORY_VERSION_CONFLICT")]:
        settings.version += 1
        settings.enabled = enabled
        error(await http.post(GRANT, json=token), 409, code)
        error(await send(http, TURN | token | {"memory_version": 2}), 409, code)
        error(await send(http, TURN | token | {"memory_version": settings.version}), 409, INVALID)
    assert settings.reads == 1
    assert await grant(http) != token
    trial.adapter.generate.assert_not_awaited()


async def test_revoke_is_independent_of_account_storage_and_other_temporary_chats(trial, settings):
    http = trial.http
    first, second = await grant(http), await grant(http)
    assert first != second
    with patch.object(trial.sheets, "_transaction", side_effect=SheetError("SHEET_UNAVAILABLE")) as transaction:
        await revoke(http, first)
        await revoke(http, first)
        error(await http.post(GRANT, json=first), 409, INVALID)
        error(await send(http, TURN | first | {"memory_version": 2}), 409, INVALID)
        transaction.assert_not_called()
    assert body(await http.post(GRANT, json=second))["temporary_grant"] == second["temporary_grant"]
    assert body(await send(http, TURN | second | {"memory_version": 2}))["memory"]["applied"] == [rule(16)]


@pytest.mark.parametrize("same_user", [False, True])
async def test_a_different_session_cannot_read_use_or_revoke_a_grant(trial, settings, same_user):
    http = trial.http
    token = await grant(http)
    previous = http.cookies[trial.auth.session_name]
    login = secrets.token_urlsafe(32)
    second = USER if same_user else Identity(uuid4(), "anna@example.invalid")
    trial.auth.store.session.side_effect = {previous: USER, login: second}.get
    http.cookies.set(trial.auth.session_name, login)
    http.headers["X-CSRF-Token"] = body(await http.get("session"))["csrf"]
    error(await http.post(GRANT, json=token), 409, INVALID)
    error(await http.request("DELETE", GRANT, json=token), 409, INVALID)
    error(await send(http, TURN | token | {"memory_version": 2}), 409, INVALID)
    assert settings.reads == 1
    http.cookies.set(trial.auth.session_name, previous)
    http.headers["X-CSRF-Token"] = body(await http.get("session"))["csrf"]
    assert body(await http.post(GRANT, json=token))["items"] == [rule(16)]


async def test_authorization_has_a_fixed_expiry_and_does_not_renew_on_query(trial, settings):
    http = trial.http
    with patch("app.temporary_memory.monotonic", return_value=0) as clock:
        token = await grant(http)
        clock.return_value = LIFETIME - 0.5
        assert body(await http.post(GRANT, json=token))["expires_in"] == 1
        clock.return_value = LIFETIME
        error(await http.post(GRANT, json=token), 409, INVALID)
        error(await send(http, TURN | token | {"memory_version": 2}), 409, INVALID)
        assert settings.reads == 2


async def test_same_tick_at_clock_precision_boundary_does_not_add_a_second(trial, settings):
    # On a coarse clock, ceil((32000.001 + 1800) - 32000.001) is 1801.
    with patch("app.temporary_memory.monotonic", return_value=32000.001) as clock:
        issued = body(await trial.http.post(GRANT, json={}))
        assert issued["expires_in"] == LIFETIME
        clock.return_value += LIFETIME
        token = {"temporary_grant": issued["temporary_grant"]}
        error(await trial.http.post(GRANT, json=token), 409, INVALID)


async def test_capacity_is_bounded_per_app_and_expired_entries_can_be_replaced(trial, settings):
    with patch("app.temporary_memory.monotonic", return_value=0) as clock, patch("app.temporary_memory.CAPACITY", 2):
        owner = owner_digest(USER.user_id, trial.http.headers["X-CSRF-Token"])
        old = TemporaryGrants().issue(owner, 2)
        error(await trial.http.post(GRANT, json={"temporary_grant": str(old)}), 409, INVALID)
        first = await grant(trial.http)
        await grant(trial.http)
        error(await trial.http.post(GRANT, json={}), 503, "PREFERENCE_UNAVAILABLE")
        assert body(await trial.http.post(GRANT, json=first))["expires_in"] == LIFETIME
        clock.return_value = LIFETIME
        assert await grant(trial.http) != first


async def test_version_change_during_reservation_stops_before_dispatch(trial, settings):
    http = trial.http
    reserve = trial.meter.reserve

    def change_after_reserve(subject, key):
        reserve(subject, key)
        settings.version += 1

    token = await grant(http)
    with patch.object(trial.meter, "reserve", side_effect=change_after_reserve):
        error(await send(http, TURN | token | {"memory_version": 2}), 409, "MEMORY_VERSION_CONFLICT")
    trial.adapter.generate.assert_not_awaited()
    assert settings.reads == 2
    assert body(await http.get(QUOTA))["remaining"] == 2


@pytest.mark.parametrize(("transition", "status", "code"), [
    ("revoke", 409, INVALID), ("expire", 409, INVALID), ("disable", 409, "MEMORY_DISABLED"),
    ("change", 409, "MEMORY_VERSION_CONFLICT"), ("logout", 403, "SESSION_CHANGED"),
    ("unavailable", 503, "PREFERENCE_UNAVAILABLE"),
])
async def test_late_replies_are_withheld_and_personal_quota_restored(trial, settings, transition, status, code):
    http = trial.http
    entered, release = asyncio.Event(), asyncio.Event()

    async def slow(context):
        entered.set()
        await release.wait()
        return await generate(context)

    generate = trial.adapter.generate.side_effect
    trial.adapter.generate.side_effect = slow
    with patch("app.temporary_memory.monotonic", return_value=0) as clock:
        token = await grant(http)
        pending = asyncio.create_task(send(http, TURN | token | {"memory_version": 2}))
        try:
            await asyncio.wait_for(entered.wait(), 4)
            if transition == "revoke":
                await revoke(http, token)
            elif transition == "expire":
                clock.return_value = LIFETIME
            elif transition == "disable":
                settings.enabled = False
            elif transition == "change":
                settings.version += 1
            elif transition == "logout":
                trial.auth.store.session.side_effect = lambda _: None
            else:
                trial.sheets._transaction.side_effect = SheetError("SHEET_UNAVAILABLE")
        finally:
            release.set()
            response = await asyncio.wait_for(pending, 4)
    error(response, status, code)
    assert token["temporary_grant"] not in response.text
    assert settings.reads == 2
    assert trial.meter.usage(b"x" * 32).remaining == 2
