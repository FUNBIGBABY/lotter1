"""The account trial is controlled by its operator, never by browser input."""

import asyncio
import secrets
from datetime import date, datetime, timezone
from threading import Event
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

import httpx
import pytest

from app import guest_import, sync_store
from app.account_rollout import TRIAL_EMAILS, AccountRollout
from app.auth import AuthService
from app.auth_store import Grant, Identity
from app.main import create_app
from app.sheet_store import SheetStore
from app.source import sample_feed

pytestmark = pytest.mark.anyio
ORIGIN = "http://127.0.0.1:5188"
EMAIL = "alice@example.invalid"
ADDRESS = "a***@example.invalid"
ISSUE = "2026142"
SHEET = f"me/issues/{ISSUE}"
PICKS = SHEET + "/picks"
PICK = {"reds": [1, 2, 3, 4, 5, 6], "blue": 9, "origin": "manual"}
TICKET = {**PICK, "base_version": 0, "request_id": str(uuid4())}
SAVED = dict(code=ISSUE, draw_date=date(2026, 12, 10), closed=False, version=1,
             picks=[{"id": uuid4(), **PICK}])


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
async def trial():
    gate = AccountRollout()
    store, deliver, sheets = Mock(), Mock(), Mock(spec=SheetStore)
    auth = AuthService(store=store, deliver=deliver, secret=secrets.token_bytes(32), origin=ORIGIN)
    app = create_app(sample_feed(), auth=auth, sheets=sheets, rollout=gate)
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=ORIGIN + "/api/v1/", headers={"Origin": ORIGIN}
    ) as http:
        token = secrets.token_urlsafe(32)
        identity = Identity(uuid4(), EMAIL)
        sessions = {token: identity}
        store.session.side_effect = sessions.get
        store.logout.side_effect = sessions.pop
        store.issue.return_value = (uuid4(), "012345")
        yield SimpleNamespace(gate=gate, store=store, sheets=sheets, auth=auth, http=http, deliver=deliver,
                              token=token, identity=identity, sessions=sessions)


def denied(response, code="ACCOUNT_PAUSED", status=503):
    assert response.status_code == status, response.text
    assert response.headers["cache-control"] == "no-store" and "set-cookie" not in response.headers
    assert ADDRESS not in response.text and EMAIL not in response.text
    body = response.json()
    assert set(body) == {"request_id", "error"} and body["request_id"] == response.headers["x-request-id"]
    assert body["error"]["code"] == code and body["error"]["retryable"] is (status == 503)


async def session(trial, stage, email=None):
    current = await trial.http.get("session")
    assert current.status_code == 200, current.text
    data = current.json()
    assert data["stage"] == stage and data["email"] == email
    assert trial.token not in current.text and len(data["csrf"]) == 64
    trial.http.headers["X-CSRF-Token"] = data["csrf"]
    return data["csrf"]


async def test_only_the_operator_can_change_a_valid_stage(trial):
    assert trial.gate.stage == "off"
    for value in ("", "WRITE", "admin", None, 1):
        with pytest.raises(ValueError):
            trial.gate.set_stage(value)
        assert trial.gate.stage == "off"
    denied(await trial.http.get("session?stage=write"), "INVALID_QUERY", 422)
    denied(await trial.http.post(PICKS + "?stage=write", json=TICKET, headers={"X-Stage": "write"}))
    await session(trial, "off")
    assert not trial.store.mock_calls and not trial.sheets.mock_calls


async def test_rollout_alone_cannot_mount_unconfigured_account_services(trial):
    trial.gate.set_stage("write")
    for auth in (None, trial.auth):
        app = create_app(sample_feed(), auth=auth, rollout=trial.gate)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=ORIGIN + "/api/v1/") as http:
            denied(await http.get(SHEET), "NOT_FOUND", 404)
            result = await http.get("session")
            if auth is None:
                denied(result, "NOT_FOUND", 404)
            else:
                assert result.json()["stage"] == "write"


@pytest.mark.parametrize("stage", ["off", "login", "import", "write"])
async def test_gate_is_applied_to_every_account_operation_before_validation(trial, stage):
    trial.gate.set_stage(stage)
    # Missing credentials and bodies would normally give 403 or 422.
    # Paused routes cannot reach parameter validation or a database call.
    auth = [("POST", "auth/" + suffix) for suffix in ("code", "verify", "register")]
    reads = [("GET", path) for path in ("me/history", SHEET, "me/changes")] + [("POST", "me/imports")]
    pick = PICKS + "/" + str(uuid4())
    writes = [("POST", PICKS), ("PUT", pick), ("DELETE", pick), ("DELETE", "me/history/" + ISSUE),
              ("PUT", "me/drafts/" + ISSUE), ("PUT", "me/analyses/" + ISSUE),
              ("PUT", "me/favorites/" + str(uuid4()))]
    for required, endpoints in enumerate((auth, reads, writes), start=1):
        for method, target in endpoints:
            response = await trial.http.request(method, target)
            if required > ("off", "login", "import", "write").index(stage):
                denied(response)
            else:
                assert response.status_code in (403, 422), (method, target, response.text)
    await session(trial, stage)
    assert not trial.store.mock_calls and not trial.sheets.mock_calls


async def test_login_is_limited_before_challenge_or_delivery(trial):
    trial.gate.set_stage("login")
    await session(trial, "login")
    assert TRIAL_EMAILS and all(email.endswith(".invalid") for email in TRIAL_EMAILS)
    for email in ["alice@example.org", "guest@example.invalid", "Alice@example.invalid",
                  "alice+other@example.invalid", "alice@example.invalid.test"]:
        result = await trial.http.post("auth/code", json={"email": email})
        denied(result, "TRIAL_ONLY", 403)
        assert email not in result.text
    trial.store.issue.assert_not_called()
    trial.deliver.assert_not_called()
    sent = await trial.http.post("auth/code", json={"email": " alice@EXAMPLE.INVALID "})
    assert sent.status_code == 200
    trial.store.issue.assert_called_once_with(EMAIL)
    trial.deliver.assert_called_once_with(EMAIL, "012345")
    proof = dict(challenge_id=sent.json()["challenge_id"], code="012345")
    registration = secrets.token_urlsafe(32)
    trial.store.verify.return_value = Grant(None, registration, EMAIL)
    trial.store.register.return_value = Grant(trial.token, None, EMAIL)
    assert (await trial.http.post("auth/verify", json=proof)).json()["registration_token"] == registration
    signup = await trial.http.post("auth/register", json={"registration_token": registration})
    assert signup.json()["stage"] == "login" and signup.json()["email"] == ADDRESS
    assert {c.path for c in trial.http.cookies.jar if c.name == trial.auth.session_name} == {
        "/api/v1/session", "/api/v1/auth", "/api/v1/me",
    }
    for path in ("state", "draws", "replay/2026142/history", "replay/2026142/reveal"):
        assert "cookie" not in trial.http.build_request("GET", path).headers
    await session(trial, "login", ADDRESS)
    denied(await trial.http.get(SHEET))
    assert not trial.sheets.mock_calls
    logged_out = await trial.http.delete("session")
    assert logged_out.json()["stage"] == "login" and logged_out.json()["email"] is None
    await session(trial, "login")
    trial.store.verify.return_value = Grant(trial.token, None, EMAIL)
    verified = await trial.http.post("auth/verify", json=proof)
    assert verified.json()["stage"] == "login" and verified.json()["email"] == ADDRESS


async def test_import_stage_keeps_read_identity_and_admits_only_the_explicit_import(trial, monkeypatch):
    trial.http.cookies.set(trial.auth.session_name, trial.token)
    trial.gate.set_stage("import")
    await session(trial, "import", ADDRESS)
    trial.sheets.get.return_value = SAVED
    trial.sheets.history.return_value = dict(items=[], next_before=None)
    changes = Mock(return_value=dict(cursor=1, changes=[], reset=True, more=False))
    monkeypatch.setattr(sync_store, "changes", changes)
    for target in (SHEET, "me/history", "me/changes"):
        assert (await trial.http.get(target)).status_code == 200
    trial.sheets.get.assert_called_once_with(trial.identity.user_id, ISSUE)
    changes.assert_called_once_with(trial.sheets, trial.identity.user_id, after=None, limit=50)
    local_id, operation_id = str(uuid4()), uuid4()
    imported = Mock(return_value=dict(operation_id=operation_id, revision=2, imported=1, skipped=0, replayed=False,
                                      items=[dict(kind="pick", local_id=local_id, status="imported")]))
    monkeypatch.setattr(guest_import, "apply", imported)
    body = dict(request_id=str(operation_id), base_version=1, source_id=str(uuid4()),
                picks=[dict(id=local_id, issue=ISSUE, **PICK)], drafts=[], favorites=[], analyses=[])
    denied(await trial.http.post("me/imports", json=body, headers={"X-CSRF-Token": "wrong"}),
           "SESSION_CHANGED", 403)
    imported.assert_not_called()
    assert (await trial.http.post("me/imports", json=body)).json()["imported"] == 1
    assert imported.call_args.args[1] == trial.identity.user_id
    denied(await trial.http.post(PICKS, json=TICKET))
    trial.sheets.write.assert_not_called()
    trial.gate.set_stage("write")
    trial.sheets.write.return_value = dict(sheet=SAVED, accepted_at=datetime.now(timezone.utc),
                                           revision=3, replayed=False)
    assert (await trial.http.post(PICKS, json=TICKET)).status_code == 200
    trial.sheets.write.assert_called_once()
    trial.gate.set_stage("login")
    denied(await trial.http.post("me/imports", json=body))
    imported.assert_called_once()


@pytest.mark.parametrize("use_old_csrf", [False, True])
async def test_off_hides_identity_without_revoking_it_and_permits_only_bound_logout(trial, use_old_csrf):
    trial.gate.set_stage("write")
    # Set the actual trial cookie path so logout removes the same cookie.
    for path in trial.auth.session_paths:
        trial.http.cookies.set(trial.auth.session_name, trial.token, domain="127.0.0.1", path=path)
    original = await session(trial, "write", ADDRESS)
    trial.store.session.reset_mock()
    trial.gate.set_stage("off")
    paused = await session(trial, "off")
    assert paused != original
    denied(await trial.http.get(SHEET, headers={"X-CSRF-Token": original}))
    trial.store.session.assert_not_called()
    trial.store.logout.assert_not_called()
    trial.gate.set_stage("import")
    denied(await trial.http.get(SHEET), "SESSION_CHANGED", 403)
    assert await session(trial, "import", ADDRESS) == original
    trial.gate.set_stage("off")
    for invalid in ({"Origin": "https://other.invalid"}, {"X-CSRF-Token": "0" * 64},
                    {"Cookie": trial.auth.session_name + "=" + secrets.token_urlsafe(32)}):
        denied(await trial.http.delete("session", headers=invalid), "SESSION_CHANGED", 403)
    trial.store.logout.assert_not_called()
    result = await trial.http.delete("session", headers={"X-CSRF-Token": original if use_old_csrf else paused})
    assert result.json()["stage"] == "off" and result.json()["email"] is None
    trial.store.logout.assert_called_once_with(trial.token)
    assert all(c.name != trial.auth.session_name for c in trial.http.cookies.jar)
    trial.gate.set_stage("write")
    await session(trial, "write")


@pytest.mark.parametrize("phase", ["authenticate", "read", "write"])
async def test_switch_waits_for_inflight_work_and_discards_late_private_results(trial, phase):
    trial.http.cookies.set(trial.auth.session_name, trial.token)
    trial.gate.set_stage("write")
    await session(trial, "write", ADDRESS)
    entered, release, finished = Event(), Event(), Event()

    def blocked(*args, **kwargs):
        entered.set()
        assert release.wait(5)
        finished.set()
        if phase == "authenticate":
            return trial.identity
        if phase == "write":
            return dict(sheet=SAVED, accepted_at=datetime.now(timezone.utc), revision=2, replayed=False)
        return SAVED

    if phase == "authenticate":
        trial.store.session.side_effect = blocked
    else:
        trial.sheets.write.side_effect = trial.sheets.get.side_effect = blocked
    task = asyncio.create_task(trial.http.get(SHEET) if phase == "read" else trial.http.post(PICKS, json=TICKET))
    assert await asyncio.to_thread(entered.wait, 5)
    switching = asyncio.create_task(asyncio.to_thread(trial.gate.set_stage, "off"))
    try:
        for _ in range(100):
            response = await trial.http.get("session", headers={"Cookie": ""})
            if response.status_code == 503:
                break
            await asyncio.sleep(0.005)
        denied(response)
        assert not switching.done() and not finished.is_set()
        assert (await trial.http.get("state")).status_code == 200
    finally:
        release.set()
    late = await task
    await switching
    assert finished.is_set() and trial.gate.stage == "off"
    denied(late)
    if phase == "authenticate":
        trial.sheets.write.assert_not_called()
    assert "reds" not in late.text and "picks" not in late.text
    await session(trial, "off")
