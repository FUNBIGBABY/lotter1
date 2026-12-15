"""Single-profile browser session checks. No network listener or mail delivery."""

import secrets
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

import httpx
import pytest

from app.account_rollout import AccountRollout
from app.auth import AuthService
from app.auth_store import AuthError, AuthStore, Grant, Identity
from app.main import create_app
from app.personal_auth import PersonalAuthService
from app.sheet_store import SheetStore
from app.source import sample_feed

pytestmark = pytest.mark.anyio
ORIGIN = "http://127.0.0.1:5197"
BASE = ORIGIN + "/api/v1/"
BOOTSTRAP = {"X-Shicai-Personal": "1"}


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
async def site():
    store, sheets = Mock(spec=AuthStore), Mock(spec=SheetStore)
    active = {}

    def issue(owner):
        token = secrets.token_urlsafe(32)
        active[token] = owner
        return Grant(token, None, owner.email)

    store.personal_login.side_effect = issue
    store.session.side_effect = active.get
    sheets.history.return_value = {"items": [], "next_before": None}
    auth = PersonalAuthService(store, ORIGIN, secrets.token_bytes(32), owner_id=uuid4())
    gate = AccountRollout("write")
    app = create_app(sample_feed(), auth=auth, sheets=sheets, rollout=gate)
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=BASE
    ) as http:
        yield SimpleNamespace(app=app, store=store, auth=auth, sheets=sheets, gate=gate, http=http, active=active)
    store.issue.assert_not_called()
    store.close.assert_called_once()


@pytest.mark.parametrize("origin", [
    "http://localhost:5197", "http://127.0.0.1", "http://127.0.0.1:0", "http://127.0.0.1:65536",
    "http://user@127.0.0.1:5197", "http://127.0.0.1:5197/", "http://0.0.0.0:5197", "https://127.0.0.1:5197",
])
def test_origin_must_be_the_exact_personal_listener(origin):
    with pytest.raises(ValueError):
        PersonalAuthService(Mock(), origin, secrets.token_bytes(32), owner_id=uuid4())


def denied(response, status=403):
    assert response.status_code == status
    assert response.headers["cache-control"] == "no-store"
    assert "set-cookie" not in response.headers and "x-shicai-personal" not in response.headers
    assert "csrf" not in response.json()


@pytest.mark.parametrize("headers", [
    {}, {"X-Shicai-Personal": "0"}, [*BOOTSTRAP.items(), *BOOTSTRAP.items()],
    {**BOOTSTRAP, "Host": "localhost:5197"}, {**BOOTSTRAP, "Origin": "http://127.0.0.1:5198"},
    {**BOOTSTRAP, "Sec-Fetch-Site": "same-site"}, {**BOOTSTRAP, "Sec-Fetch-Site": "cross-site"},
])
async def test_personal_bootstrap_is_not_a_public_read(site, headers):
    denied(await site.http.get("session", headers=headers))
    site.store.personal_login.assert_not_called()


async def test_non_loopback_peer_and_paused_rollout_do_not_issue_sessions(site):
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=site.app, client=("192.0.2.1", 55109)), base_url=BASE
    ) as other:
        denied(await other.get("session", headers=BOOTSTRAP))
    denied(await site.http.get("session?personal=1", headers=BOOTSTRAP), 422)
    for stage in ("off", "login", "import"):
        site.gate.set_stage(stage)
        denied(await site.http.get("session", headers=BOOTSTRAP), 503)
    site.store.personal_login.assert_not_called()


async def test_only_explicit_session_bootstrap_can_issue_a_cookie(site):
    assert (await site.http.get("state", headers=BOOTSTRAP)).status_code == 200
    denied(await site.http.get("me/history", headers={**BOOTSTRAP, "X-CSRF-Token": "a" * 64}))
    site.store.personal_login.assert_not_called()
    first = await site.http.get("session", headers={**BOOTSTRAP, "Sec-Fetch-Site": "same-origin"})
    assert first.status_code == 200 and first.headers["x-shicai-personal"] == "1"
    assert first.headers["x-shicai-storage"] == "persistent"
    assert first.headers["cache-control"] == "no-store"
    assert first.json()["email"] == "p***@example.invalid" and first.json()["stage"] == "write"
    assert site.auth.owner.email not in first.text and str(site.auth.owner.user_id) not in first.text
    cookies = first.headers.get_list("set-cookie")
    assert len(cookies) == 2
    for path, cookie in zip(["/api/v1/session", "/api/v1/me"], cookies, strict=True):
        assert f"Path={path}" in cookie and "HttpOnly" in cookie and "SameSite=strict" in cookie
    csrf = first.json()["csrf"]
    second = await site.http.get("session", headers=BOOTSTRAP)
    assert second.json()["csrf"] == csrf and "set-cookie" not in second.headers
    assert second.headers["x-shicai-personal"] == "1"
    site.store.personal_login.assert_called_once_with(site.auth.owner)
    valid = {"X-CSRF-Token": csrf}
    denied(await site.http.get("me/history", headers={"X-CSRF-Token": "a" * 64}))
    denied(await site.http.get("me/history", headers={**valid, "Sec-Fetch-Site": "same-site"}))
    site.sheets.history.assert_not_called()
    assert (await site.http.get("me/history", headers=valid)).status_code == 200
    assert site.sheets.history.call_args.args[0] == site.auth.owner.user_id


async def test_bootstrap_cannot_authorize_a_write_without_origin_and_current_csrf(site):
    session = (await site.http.get("session", headers=BOOTSTRAP)).json()
    csrf = {"X-CSRF-Token": session["csrf"]}
    pick = {"reds": [1, 2, 3, 4, 5, 6], "blue": 7, "origin": "manual",
            "base_version": 0, "request_id": str(uuid4())}
    for headers in [csrf, {**csrf, "Origin": "http://127.0.0.1:5198"},
                    {"Origin": ORIGIN, "X-CSRF-Token": "a" * 64}]:
        denied(await site.http.post("me/issues/2026142/picks", headers=headers, json=pick))
    assert not site.sheets.mock_calls


async def test_stale_session_requires_rebootstrap_and_never_adopts_another_owner(site):
    first = (await site.http.get("session", headers=BOOTSTRAP)).json()
    site.active.clear()
    denied(await site.http.get("me/history", headers={"X-CSRF-Token": first["csrf"]}))
    assert site.store.personal_login.call_count == 1
    renewed = (await site.http.get("session", headers=BOOTSTRAP)).json()
    assert renewed["csrf"] != first["csrf"]
    denied(await site.http.get("me/history", headers={"X-CSRF-Token": first["csrf"]}))
    token, = site.active
    site.active[token] = Identity(uuid4(), site.auth.owner.email)
    denied(await site.http.get("session", headers=BOOTSTRAP))
    denied(await site.http.get("me/history", headers={"X-CSRF-Token": renewed["csrf"]}))
    site.sheets.history.assert_not_called()


async def test_no_email_or_logout_routes_and_no_guest_fallback(site):
    for action in ("code", "verify", "register"):
        denied(await site.http.post("auth/" + action, json={}), 404)
    denied(await site.http.delete("session"), 405)
    site.store.personal_login.side_effect = AuthError("AUTH_UNAVAILABLE")
    denied(await site.http.get("session", headers=BOOTSTRAP), 503)


async def test_marker_cannot_enable_personal_sessions_on_a_normal_server():
    store = Mock(spec=AuthStore)
    auth = AuthService(store=store, deliver=Mock(), origin=ORIGIN, secret=secrets.token_bytes(32))
    app = create_app(sample_feed(), auth=auth)
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=BASE
    ) as http:
        response = await http.get("session", headers=BOOTSTRAP)
        assert response.json()["email"] is None and "x-shicai-personal" not in response.headers
        assert "x-shicai-storage" not in response.headers
        store.personal_login.assert_not_called()
