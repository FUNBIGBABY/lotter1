"""U03 wire contract. Delivery and the store are local doubles, with no database or mail service."""

import secrets
from unittest.mock import Mock, call
from uuid import UUID, uuid4

import httpx
import pytest

from app.auth import AuthService
from app.auth_store import AuthError, Grant, Identity
from app.main import create_app
from app.source import Feed, sample_feed

pytestmark = pytest.mark.anyio
ORIGIN = "https://test"
BASE = ORIGIN + "/api/v1/"
EMAIL = "First.Last+Blue@example.org"
MASKED = "F***@example.org"
CODE = "016258"


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
def store():
    backend = Mock()
    backend.issue.return_value = (uuid4(), CODE)
    backend.session.return_value = None
    return backend


@pytest.fixture
def deliver():
    return Mock()


@pytest.fixture
def phase():
    return [sample_feed("before")]


@pytest.fixture
async def http(store, deliver, phase):
    service = AuthService(store=store, deliver=deliver, origin=ORIGIN, secret=secrets.token_bytes(32))
    source = Feed("sample", lambda: phase[0].read(), lambda: phase[0].now())
    app = create_app(source, auth=service)
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=BASE
    ) as client:
        yield client
    store.close.assert_called_once()


def body(response, status=200):
    assert response.status_code == status
    assert response.headers["cache-control"] == "no-store"
    payload = response.json()
    request_id = payload.pop("request_id")
    assert UUID(request_id).version == 4 and request_id == response.headers["x-request-id"]
    assert EMAIL not in response.text and CODE not in str(payload.get("error", {}))
    return payload


def error(response, status, code):
    result = body(response, status)
    assert set(result) == {"error"}
    problem = result["error"]
    assert problem["code"] == code and problem["message"]
    assert isinstance(problem["retryable"], bool)
    return problem


def headers(csrf):
    return {"Origin": ORIGIN, "X-CSRF-Token": csrf}


async def session(http, email=None):
    result = body(await http.get("session"))
    assert set(result) == {"stage", "email", "csrf"} and result["email"] == email and result["csrf"]
    assert result["stage"] == "write"
    return result["csrf"]


async def test_guest_entry_does_not_mount_auth():
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=create_app(sample_feed())), base_url=BASE) as client:
        for path in ("auth/code", "auth/verify", "auth/register"):
            error(await client.post(path, json={}), 404, "NOT_FOUND")
        error(await client.get("session"), 404, "NOT_FOUND")
        error(await client.delete("session"), 404, "NOT_FOUND")


async def test_expiry_resend_and_explicit_signup_across_cutoff(http, store, deliver, phase, caplog):
    """A16. Authentication does not pin the old issue or accept guest picks."""
    assert body(await http.get("state"))["current_issue"]["code"] == "2026142"
    first, second = uuid4(), uuid4()
    store.issue.side_effect = [(first, CODE), (second, "074261")]
    signup, token = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
    store.verify.side_effect = [AuthError("CODE_EXPIRED"), Grant(token=None, registration_token=signup, email=EMAIL)]
    store.register.return_value = Grant(token=token, registration_token=None, email=EMAIL)
    csrf = await session(http)
    form = {"email": " First.Last+Blue@EXAMPLE.ORG "}
    sent = body(await http.post("auth/code", headers=headers(csrf), json=form))
    assert sent == {"challenge_id": str(first), "expires_in": 300, "resend_in": 60}
    expired = await http.post("auth/verify", headers=headers(csrf),
                              json={"challenge_id": str(first), "code": CODE})
    error(expired, 400, "CODE_EXPIRED")
    phase[0] = sample_feed("waiting")
    csrf = await session(http)
    resent = body(await http.post("auth/code", headers=headers(csrf), json=form))
    assert resent["challenge_id"] == str(second)
    assert store.issue.call_args_list == [call(EMAIL), call(EMAIL)]
    assert deliver.call_args_list == [call(EMAIL, CODE), call(EMAIL, "074261")]
    verified = await http.post("auth/verify", headers=headers(csrf),
                               json={"challenge_id": str(second), "code": "074261"})
    assert body(verified) == {"registration_token": signup}
    assert store.verify.call_args_list == [call(first, CODE), call(second, "074261")]
    store.register.assert_not_called()
    csrf = await session(http)
    created = await http.post("auth/register", headers=headers(csrf), json={"registration_token": signup})
    store.register.assert_called_once_with(signup)
    result = body(created)
    assert set(result) == {"stage", "email", "csrf"} and result["email"] == MASKED
    assert result["stage"] == "write"
    assert token not in created.text and signup not in created.text
    identity = Identity(user_id=uuid4(), email=EMAIL)
    store.session.side_effect = lambda candidate: identity if candidate == token else None
    await session(http, MASKED)
    assert body(await http.get("state"))["current_issue"]["code"] == "2026143"
    for value in (EMAIL, CODE, "074261", token, signup):
        assert value not in caplog.text


async def test_existing_user_session_cookie_rotation_and_revocation(http, store):
    token = secrets.token_urlsafe(32)
    store.verify.return_value = Grant(token=token, registration_token=None, email=EMAIL)
    identity = Identity(user_id=uuid4(), email=EMAIL)
    sessions = {token: identity}
    store.session.side_effect = sessions.get
    store.logout.side_effect = sessions.pop
    guest = await session(http)
    challenge = body(await http.post("auth/code", json={"email": EMAIL}, headers=headers(guest)))
    proof = {"challenge_id": challenge["challenge_id"], "code": CODE}
    logged_in = await http.post("auth/verify", json=proof, headers=headers(guest))
    result = body(logged_in)
    assert result["email"] == MASKED and result["csrf"] != guest and token not in logged_in.text
    store.register.assert_not_called()
    cookies = [value for value in logged_in.headers.get_list("set-cookie") if token in value]
    assert len(cookies) == 1
    attributes = cookies[0].lower().split("; ")[1:]
    assert {"secure", "httponly", "samesite=lax", "path=/", "max-age=604800"} <= set(attributes)
    assert not any(attr.startswith("domain=") for attr in attributes)
    current = await session(http, MASKED)
    assert current == result["csrf"]
    error(await http.delete("session", headers=headers(guest)), 403, "SESSION_CHANGED")
    store.logout.assert_not_called()
    for action, data in (("auth/code", {"email": "other@example.org"}), ("auth/verify", proof)):
        error(await http.post(action, json=data, headers=headers(current)), 409, "SESSION_CHANGED")
    store.verify.assert_called_once()
    store.issue.assert_called_once()
    logged_out = body(await http.delete("session", headers=headers(current)))
    assert logged_out["email"] is None and logged_out["csrf"] not in (current, guest)
    store.logout.assert_called_once_with(token)
    assert not any(token in value for value in http.cookies.values())
    assert await session(http) == logged_out["csrf"]
    # The browser dropping its cookie alone would not invalidate a previous copy.
    store.session.reset_mock()
    stale = await http.get("session", headers={"cookie": cookies[0].split(";", 1)[0]})
    assert body(stale)["email"] is None
    store.session.assert_called_with(token)


@pytest.mark.parametrize("method, route, payload", [
    ("POST", "auth/code", {"email": EMAIL}),
    ("POST", "auth/verify", {"challenge_id": str(uuid4()), "code": CODE}),
    ("POST", "auth/register", {"registration_token": secrets.token_urlsafe(32)}),
    ("DELETE", "session", None),
])
async def test_write_routes_require_matching_origin_and_csrf(http, store, deliver, method, route, payload):
    csrf = await session(http)
    valid = list(headers(csrf).items())
    for fields in ({"Origin": ORIGIN}, {"X-CSRF-Token": csrf}, headers("wrong"),
                   {**headers(csrf), "Origin": ORIGIN + ".invalid"}, {**headers(csrf), "Host": "other.invalid"},
                   [*valid, ("Origin", ORIGIN)], [*valid, ("X-CSRF-Token", csrf)]):
        res = await http.request(method, route, headers=fields, json=payload)
        error(res, 403, "SESSION_CHANGED")
    query = await http.request(method, route + "?extra=1", headers=headers(csrf), json=payload)
    error(query, 422, "INVALID_QUERY")
    error(await http.get("session?extra=1"), 422, "INVALID_QUERY")
    for operation in (store.issue, store.verify, store.register, store.logout, deliver):
        operation.assert_not_called()


@pytest.mark.parametrize("path, payload, problem", [
    ("auth/code", {"email": "missing-domain@"}, "INVALID_EMAIL"),
    ("auth/code", {"email": EMAIL, "memory": True}, "INVALID_QUERY"),
    ("auth/verify", {"challenge_id": str(uuid4()), "code": 123456}, "INVALID_QUERY"),
    ("auth/verify", {"challenge_id": str(uuid4()), "code": CODE, "picks": ["01"]}, "INVALID_QUERY"),
    ("auth/register", {"registration_token": secrets.token_urlsafe(32), "email": EMAIL}, "INVALID_QUERY"),
])
async def test_reject_bad_inputs_and_client_account_fields(http, store, deliver, path, payload, problem):
    rejected = await http.post(path, headers=headers(await session(http)), json=payload)
    error(rejected, 422, problem)
    assert payload.get("registration_token", "missing-domain@") not in rejected.text
    for operation in (store.issue, store.verify, store.register, deliver):
        operation.assert_not_called()


@pytest.mark.parametrize("code", ["CODE_INVALID", "CODE_USED", "REGISTRATION_EXPIRED", "AUTH_UNAVAILABLE"])
async def test_failed_proofs_do_not_start_a_session(http, store, code):
    csrf = await session(http)
    signup = secrets.token_urlsafe(32)
    if code == "REGISTRATION_EXPIRED":
        store.register.side_effect = AuthError(code)
        endpoint, payload = "auth/register", {"registration_token": signup}
    else:
        store.verify.side_effect = AuthError(code)
        endpoint, payload = "auth/verify", {"challenge_id": str(uuid4()), "code": CODE}
    result = await http.post(endpoint, json=payload, headers=headers(csrf))
    error(result, 503 if code == "AUTH_UNAVAILABLE" else 400, code)
    assert signup not in result.text
    await session(http)


async def test_cooldown_surfaces_retry_time_without_delivery(http, store, deliver):
    store.issue.side_effect = AuthError("RATE_LIMITED", retry_after=37)
    res = await http.post("auth/code", json={"email": EMAIL}, headers=headers(await session(http)))
    assert error(res, 429, "RATE_LIMITED")["retry_after"] == 37
    assert res.headers["Retry-After"] == "37"
    deliver.assert_not_called()


async def test_delivery_failure_cancels_code_and_keeps_diagnostics_private(http, store, deliver, caplog):
    deliver.side_effect = OSError(f"mailbox failed for {EMAIL} with code {CODE}")
    res = await http.post("auth/code", json={"email": EMAIL}, headers=headers(await session(http)))
    error(res, 503, "DELIVERY_FAILED")
    store.cancel.assert_called_once_with(store.issue.return_value[0])
    assert EMAIL not in caplog.text and CODE not in caplog.text
    await session(http)


async def test_generic_failure_is_sanitized_and_does_not_interrupt_guest_reads(http, store, caplog):
    token = secrets.token_urlsafe(32)
    store.register.side_effect = RuntimeError(f"registration failed {EMAIL} {CODE} {token}")
    result = await http.post("auth/register", json={"registration_token": token}, headers=headers(await session(http)))
    error(result, 500, "INTERNAL_ERROR")
    public = (caplog.text + result.text).replace(result.headers["x-request-id"], "")
    for value in (EMAIL, CODE, token):
        assert value not in public
    assert body(await http.get("state"))["source"] == "sample"


async def test_session_failures_do_not_silently_sign_out(http, store):
    token = secrets.token_urlsafe(32)
    store.verify.return_value = Grant(token=token, registration_token=None, email=EMAIL)
    proof = {"challenge_id": str(uuid4()), "code": CODE}
    body(await http.post("auth/verify", json=proof, headers=headers(await session(http))))
    store.session.side_effect = AuthError("AUTH_UNAVAILABLE")
    failed = await http.get("session")
    error(failed, 503, "AUTH_UNAVAILABLE")
    assert "set-cookie" not in failed.headers
    store.logout.assert_not_called()
    assert any(token in value for value in http.cookies.values())


@pytest.mark.parametrize("origin", ["http://127.0.0.1", "http://0.0.0.0:5184", "http://test:5184", "https://test/path"])
def test_trial_cannot_relax_https_outside_explicit_loopback(store, deliver, origin):
    with pytest.raises(ValueError):
        AuthService(store=store, deliver=deliver, origin=origin, secret=secrets.token_bytes(32))


async def test_trial_guest_cookies_exclude_public_paths_and_use_distinct_names_per_port(store, deliver):
    cookies = []
    for port in (5184, 5185):
        origin = f"http://127.0.0.1:{port}"
        service = AuthService(store=store, deliver=deliver, origin=origin, secret=secrets.token_bytes(32))
        app = create_app(sample_feed(), auth=service)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=origin + "/api/v1/") as client:
            for suffix in ("guest", "session"):
                client.cookies.set(f"shicai-trial-{port}-{suffix}", "old", domain="127.0.0.1", path="/api/v1")
            await session(client)
            jar = list(client.cookies.jar)
            assert {c.path for c in jar} == {"/api/v1/session", "/api/v1/auth"}
            assert all(c.name == service.guest_name and not c.domain_specified for c in jar)
            cookies.append(service.guest_name)
    assert cookies[0] != cookies[1]
