"""Account history HTTP checks. No database, delivery provider or network is needed."""

import secrets
from datetime import date, datetime, timezone
from unittest.mock import Mock
from uuid import UUID, uuid4

import httpx
import pytest

from app.auth import AuthService
from app.auth_store import Identity
from app.main import create_app
from app.sheet_store import SheetError, SheetStore
from app.source import sample_feed

pytestmark = pytest.mark.anyio
ORIGIN = "https://trial.example"
BASE = ORIGIN + "/api/v1/"
ISSUE = "02026142"
SHEET = f"me/issues/{ISSUE}"
PICKS = SHEET + "/picks"
PICK_ID = uuid4()
PICK = PICKS + "/" + str(PICK_ID)
USER = Identity(uuid4(), "alex@example.org")
NUMBERS = {"reds": [1, 2, 14, 16, 17, 33], "blue": 16, "origin": "mixed"}
BODY = {"request_id": str(uuid4()), "base_version": 0, **NUMBERS}
HISTORY = f"me/history/{ISSUE}"
ERASE = {"request_id": str(uuid4()), "base_version": 4, "delete_analysis": False, "analysis_version": 7}
DAY = date(2026, 12, 10)
STAMP = datetime(2026, 12, 10, 2, tzinfo=timezone.utc)


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
def auth():
    return AuthService(store=Mock(), deliver=Mock(), secret=secrets.token_bytes(32), origin=ORIGIN)


@pytest.fixture
def store():
    return Mock(spec=SheetStore)


@pytest.fixture
async def http(auth, store):
    app = create_app(sample_feed(), auth=auth, sheets=store)
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=BASE
    ) as client:
        token = secrets.token_urlsafe(32)
        auth.store.session.side_effect = {token: USER}.get
        client.cookies.set(auth.session_name, token)
        csrf = (await client.get("session")).json()["csrf"]
        client.headers.update({"X-CSRF-Token": csrf, "Origin": ORIGIN})
        yield client
    store.close.assert_called_once()
    auth.store.close.assert_called_once()


def payload(response, status=200):
    assert response.status_code == status
    assert response.headers["cache-control"] == "no-store"
    assert USER.email not in response.text and str(USER.user_id) not in response.text
    body = response.json()
    trace = body.pop("request_id")
    assert UUID(trace).version == 4 and response.headers["x-request-id"] == trace
    assert trace != BODY["request_id"]
    return body


def failure(response, status, code):
    body = payload(response, status)
    assert set(body) == {"error"}
    assert body["error"]["code"] == code and body["error"]["message"]
    assert body["error"]["retryable"] is (status in (500, 503))


async def test_routes_require_both_account_services(auth):
    for option in (None, auth):
        app = create_app(sample_feed(), auth=option)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=BASE) as client:
            failure(await client.get(SHEET), 404, "NOT_FOUND")
            failure(await client.get("me/history"), 404, "NOT_FOUND")
            failure(await client.request("DELETE", HISTORY, json=ERASE), 404, "NOT_FOUND")
            failure(await client.post(PICKS, json=BODY), 404, "NOT_FOUND")
    with pytest.raises(ValueError):
        create_app(sample_feed(), sheets=Mock())


async def test_read_uses_only_session_and_preserves_issue_codes(http, store):
    del http.headers["Origin"]
    store.get.return_value = dict(code=ISSUE, draw_date=DAY, closed=False, version=0, picks=[])
    assert payload(await http.get(SHEET)) == {
        "code": ISSUE, "draw_date": str(DAY), "closed": False, "version": 0, "picks": [],
    }
    store.get.assert_called_once_with(USER.user_id, ISSUE)
    store.history.return_value = dict(items=[dict(code=ISSUE, draw_date=DAY, count=5)], next_before=ISSUE)
    assert payload(await http.get("me/history")) == {
        "items": [{"code": ISSUE, "draw_date": str(DAY), "count": 5}], "next_before": ISSUE,
    }
    store.history.assert_called_once_with(USER.user_id, before=None, limit=20)
    store.history.return_value = dict(items=[], next_before=None)
    assert payload(await http.get("me/history", params={"limit": 100, "before": ISSUE})) == {
        "items": [], "next_before": None,
    }
    store.history.assert_called_with(USER.user_id, before=ISSUE, limit=100)


@pytest.mark.parametrize(("include_analysis", "version"), [(False, 7), (True, 7), (True, 0)])
async def test_delete_history_binds_scope_versions_and_operation(http, store, include_analysis, version):
    body = ERASE | dict(delete_analysis=include_analysis, analysis_version=version)
    operation_id = UUID(body["request_id"])
    store.delete_history.return_value = dict(operation_id=operation_id, code=ISSUE, revision=12,
                                             replayed=False, delete_analysis=include_analysis)
    response = await http.request("DELETE", HISTORY, json=body)
    assert response.headers["x-request-id"] != body["request_id"]
    result = payload(response)
    assert result == dict(operation_id=body["request_id"], code=ISSUE, revision=12,
                          replayed=False, delete_analysis=include_analysis)
    store.delete_history.assert_called_once_with(USER.user_id, ISSUE, request_id=operation_id,
                                                 base_version=4, delete_analysis=include_analysis,
                                                 analysis_version=version)
    store.delete_history.return_value["replayed"] = True
    assert payload(await http.request("DELETE", HISTORY, json=body)) == result | dict(replayed=True)
    assert store.delete_history.call_args_list[0] == store.delete_history.call_args_list[1]
    store.write.assert_not_called()


@pytest.mark.parametrize("change", [
    dict(request_id="bad"), dict(base_version=0), dict(base_version=True), dict(base_version=2**53),
    dict(delete_analysis=1), dict(delete_analysis="false"), dict(delete_analysis=None),
    dict(analysis_version=False), dict(analysis_version=-1), dict(analysis_version=2**53),
    dict(user_id=str(uuid4())), dict(pick_id=str(PICK_ID)), dict(target="02026143"),
])
async def test_delete_history_rejects_ambiguous_scope(http, store, change):
    failure(await http.request("DELETE", HISTORY, json=ERASE | change), 422, "INVALID_QUERY")
    assert not store.mock_calls


async def test_delete_history_requires_explicit_scope_and_valid_issue(http, store):
    for omitted in ERASE:
        failure(await http.request("DELETE", HISTORY, json={k: v for k, v in ERASE.items() if k != omitted}),
                422, "INVALID_QUERY")
    for path in ("me/history/abc", HISTORY + "?user_id=other", HISTORY + "?include_marks=true"):
        failure(await http.request("DELETE", path, json=ERASE), 422, "INVALID_QUERY")
    assert not store.mock_calls


@pytest.mark.parametrize(("code", "status"), [
    ("ISSUE_OPEN", 409), ("SCHEDULE_UNKNOWN", 409), ("VERSION_CONFLICT", 409), ("REQUEST_REUSED", 409),
    ("HISTORY_NOT_FOUND", 404), ("INVALID_HISTORY", 422), ("SHEET_UNAVAILABLE", 503),
])
async def test_delete_history_rejects_invalid_or_stale_targets(http, store, code, status):
    store.delete_history.side_effect = SheetError(code)
    failure(await http.request("DELETE", HISTORY, json=ERASE), status, code)


@pytest.mark.parametrize(("method", "path", "action"), [
    ("POST", PICKS, "add"), ("PUT", PICK, "edit"), ("DELETE", PICK, "remove"),
])
async def test_mutations_bind_path_operation_and_request_id(http, store, method, path, action):
    version = 0 if action == "add" else 3
    fields = {} if action == "remove" else NUMBERS
    picks = [{"id": PICK_ID, **NUMBERS}] if fields else []
    sheet = dict(code=ISSUE, draw_date=DAY, closed=False, version=version + 1, picks=picks)
    store.write.return_value = dict(sheet=sheet, accepted_at=STAMP, revision=7, replayed=False)
    form = dict(request_id=BODY["request_id"], base_version=version, **fields)
    result = payload(await http.request(method, path, json=form))
    store.write.assert_called_once_with(
        USER.user_id, ISSUE, action=action, request_id=UUID(form["request_id"]), base_version=version,
        pick_id=None if action == "add" else PICK_ID, **fields,
    )
    assert result == {
        "sheet": {**sheet, "draw_date": str(DAY), "picks": [{"id": str(PICK_ID), **NUMBERS}] if fields else []},
        "accepted_at": "2026-12-10T02:00:00Z", "revision": 7, "replayed": False,
    }
    # A lost response can be retried. The receipt can outlive the original pick.
    store.write.return_value.update(replayed=True, sheet={**sheet, "closed": True, "version": 12, "picks": []})
    retried = payload(await http.request(method, path, json=form))
    assert retried["replayed"] and retried["revision"] == 7 and retried["sheet"]["picks"] == []
    assert retried["sheet"]["closed"] and retried["sheet"]["version"] == 12
    assert store.write.call_args_list[0] == store.write.call_args_list[1]


@pytest.mark.parametrize("case", ["missing", "duplicate", "guest", "expired", "other_account", "wrong_host"])
async def test_private_reads_and_writes_reject_changed_session(http, store, auth, case):
    if case == "missing":
        del http.headers["X-CSRF-Token"]
    elif case == "duplicate":
        http.headers = list(http.headers.items()) + [("X-CSRF-Token", http.headers["X-CSRF-Token"])]
    elif case == "guest":
        http.cookies.clear()
        http.headers["X-CSRF-Token"] = (await http.get("session")).json()["csrf"]
    elif case == "expired":
        auth.store.session.side_effect = lambda _: None
    elif case == "wrong_host":
        http.headers["Host"] = "other.example"
    else:
        token = secrets.token_urlsafe(32)
        # Both users are shown as a***@example.org.
        auth.store.session.side_effect = {token: Identity(uuid4(), "ann@example.org")}.get
        http.cookies.set(auth.session_name, token)
    failure(await http.get(SHEET), 403, "SESSION_CHANGED")
    failure(await http.get("me/history"), 403, "SESSION_CHANGED")
    failure(await http.request("DELETE", HISTORY, json=ERASE), 403, "SESSION_CHANGED")
    failure(await http.post(PICKS, json=BODY), 403, "SESSION_CHANGED")
    assert not store.mock_calls


async def test_mutations_require_exact_origin(http, store):
    del http.headers["Origin"]
    failure(await http.post(PICKS, json=BODY), 403, "SESSION_CHANGED")
    failure(await http.request("DELETE", HISTORY, json=ERASE), 403, "SESSION_CHANGED")
    http.headers["Origin"] = ORIGIN + ".elsewhere"
    failure(await http.request("DELETE", HISTORY, json=ERASE), 403, "SESSION_CHANGED")
    failure(await http.put(PICK, json=BODY), 403, "SESSION_CHANGED")
    failure(await http.request("DELETE", PICK, json={"request_id": str(uuid4()), "base_version": 1}),
            403, "SESSION_CHANGED")
    assert not store.mock_calls


@pytest.mark.parametrize("change", [
    {"reds": [2, 1, 3, 4, 5, 6]}, {"reds": [1, 1, 3, 4, 5, 6]}, {"reds": [1, 2, 3, 4, 5]},
    {"reds": [1, 2, 3, 4, 5, 34]}, {"reds": [True, 2, 3, 4, 5, 6]}, {"blue": 0}, {"blue": 17},
    {"blue": "1"}, {"base_version": -1}, {"base_version": 2**53}, {"base_version": False},
    {"request_id": "invalid"}, {"origin": "candidate"}, {"pick_id": str(PICK_ID)}, {"user_id": str(uuid4())},
    {"origin": "ai", "message": "private"}, {"origin": "ai", "reds": [1, 2, 3]},
    {"accepted_at": STAMP.isoformat()}, {"draft": NUMBERS},
])
async def test_strict_pick_input(http, store, change):
    failure(await http.post(PICKS, json={**BODY, **change}), 422, "INVALID_QUERY")
    assert not store.mock_calls


async def test_confirmed_ai_pick_retains_origin_in_sheet_and_receipt(http, store):
    item = NUMBERS | dict(id=PICK_ID, origin="ai")
    sheet = dict(code=ISSUE, draw_date=DAY, closed=False, version=1, picks=[item])
    store.write.return_value = dict(sheet=sheet, accepted_at=STAMP, revision=7, replayed=False)
    receipt = payload(await http.post(PICKS, json=BODY | dict(origin="ai")))
    assert store.write.call_args.kwargs["origin"] == "ai"
    store.get.return_value = sheet
    assert receipt["sheet"] == payload(await http.get(SHEET))
    assert receipt["sheet"]["picks"] == [item | dict(id=str(PICK_ID))]


async def test_path_query_and_delete_shape(http, store):
    for path in (SHEET + "?user_id=abc", "me/issues/abc", "me/history?limit=0", "me/history?limit=101",
                 "me/history?before=abc", "me/history?limit=2.0", "me/history?limit=2&limit=3",
                 "me/history?before=1&before=2", "me/history?user_id=abc"):
        failure(await http.get(path), 422, "INVALID_QUERY")
    failure(await http.post(PICKS + "?user_id=abc", json=BODY), 422, "INVALID_QUERY")
    failure(await http.put(PICKS + "/abc", json=BODY), 422, "INVALID_QUERY")
    failure(await http.request("DELETE", PICK, json=BODY), 422, "INVALID_QUERY")
    assert not store.mock_calls


@pytest.mark.parametrize(("code", "status"), [
    ("ISSUE_CLOSED", 409), ("VERSION_CONFLICT", 409), ("REQUEST_REUSED", 409), ("SCHEDULE_UNKNOWN", 409),
    ("DUPLICATE_PICK", 409), ("PICK_NOT_FOUND", 404), ("INVALID_PICK", 422), ("SHEET_UNAVAILABLE", 503),
])
async def test_domain_errors(http, store, code, status):
    store.write.side_effect = SheetError(code)
    failure(await http.post(PICKS, json=BODY), status, code)


async def test_do_not_expose_store_diagnostics(http, store, caplog):
    store.get.side_effect = SheetError(USER.email)
    failure(await http.get(SHEET), 503, "SHEET_UNAVAILABLE")
    store.history.side_effect = RuntimeError(USER.email)
    failure(await http.get("me/history"), 500, "INTERNAL_ERROR")
    assert USER.email not in caplog.text
