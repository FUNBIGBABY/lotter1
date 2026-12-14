"""Account sync HTTP checks. No real delivery, server or database."""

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
USER = Identity(uuid4(), "alex@example.org")
ISSUE = "02026142"
FAVORITE_ID = str(uuid4())
DRAFT_PATH = "me/drafts/" + ISSUE
FAVORITE_PATH = "me/favorites/" + FAVORITE_ID
ANALYSIS_PATH = "me/analyses/" + ISSUE
PICKS = "me/issues/" + ISSUE + "/picks"
BASE_WRITE = {"request_id": str(uuid4()), "base_version": 3}
PICK = {"reds": [1, 2, 14, 16, 17, 33], "blue": 16}
FAVORITE = {"name": "周末", **PICK}
DRAFT = {
    "origin": "mixed", "pick": {"reds": [1, 2], "blue": None},
    "locked": {"reds": [2], "blue": None}, "excluded": {"reds": [3], "blues": [16]},
}
POINT = {"code": "02026141", "color": "blue", "n": 16}
LINE = {"kind": "line", "id": str(uuid4()), "a": POINT, "b": {"code": ISSUE, "color": "red", "n": 33}}
CIRCLE = {"kind": "circle", "id": str(uuid4()), "a": POINT}
ANALYSIS = {"startCode": "02026132", "endCode": "02026141", "connected": False, "marks": [CIRCLE, LINE]}
SAVED = {**ANALYSIS, "updatedAt": 1797200000000}
IMPORT = {
    **BASE_WRITE, "source_id": str(uuid4()),
    "picks": [{"id": str(uuid4()), "issue": ISSUE, "origin": "manual", **PICK}],
    "drafts": [{"id": str(uuid4()), "issue": ISSUE, "mode": "copy", "value": DRAFT}],
    "favorites": [{"id": FAVORITE_ID, "value": FAVORITE}],
    "analyses": [{"issue": ISSUE, "value": ANALYSIS}],
}


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
def auth():
    return AuthService(store=Mock(), deliver=Mock(), secret=secrets.token_bytes(32), origin=ORIGIN)


@pytest.fixture
def store(monkeypatch):
    from app import guest_import, sync_store

    backend = Mock(spec=SheetStore)
    backend.read_sync, backend.write_sync = Mock(), Mock()
    backend.write_import = Mock()
    monkeypatch.setattr(guest_import, "apply", backend.write_import)
    monkeypatch.setattr(sync_store, "changes", backend.read_sync)
    monkeypatch.setattr(sync_store, "mutate", backend.write_sync)
    return backend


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


def payload(response, status=200):
    assert response.status_code == status
    assert response.headers["cache-control"] == "no-store"
    assert str(USER.user_id) not in response.text and USER.email not in response.text
    result = response.json()
    trace = result.pop("request_id")
    assert UUID(trace).version == 4 and trace == response.headers["x-request-id"]
    assert trace != BASE_WRITE["request_id"]
    return result


def rejected(response, status=422, code="INVALID_QUERY"):
    result = payload(response, status)
    assert set(result) == {"error"} and result["error"]["code"] == code
    assert result["error"]["retryable"] is (status in (500, 503))


def change(entity, key, value, version=4):
    return dict(entity=entity, key=key, version=version, value=value, removed=value is None and entity != "sheet")


async def test_guest_build_omits_sync_routes(auth):
    for option in (None, auth):
        app = create_app(sample_feed(), auth=option)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=BASE) as client:
            rejected(await client.get("me/changes"), 404, "NOT_FOUND")
            rejected(await client.post("me/imports", json=IMPORT), 404, "NOT_FOUND")
            for path in (DRAFT_PATH, ANALYSIS_PATH, FAVORITE_PATH):
                rejected(await client.put(path, json={**BASE_WRITE, "value": None}), 404, "NOT_FOUND")


async def test_pull_distinguishes_full_refresh_from_zero_cursor_and_keeps_whole_revisions(http, store):
    del http.headers["Origin"]
    rows = [change("analysis", ISSUE, SAVED), change("favorite", FAVORITE_ID, FAVORITE, 5),
            change("draft", ISSUE, None, 6), change("sheet", ISSUE, None, 1)]
    store.read_sync.return_value = dict(cursor=6, reset=True, more=False, changes=rows)
    assert payload(await http.get("me/changes")) == store.read_sync.return_value
    store.read_sync.assert_called_once_with(store, USER.user_id, after=None, limit=50)
    store.read_sync.return_value = dict(cursor=4, reset=False, more=True, changes=rows[:1])
    assert payload(await http.get("me/changes?after=0&limit=1")) == store.read_sync.return_value
    store.read_sync.assert_called_with(store, USER.user_id, after=0, limit=1)
    store.read_sync.return_value = dict(cursor=6, reset=False, more=False, changes=rows[2:])
    assert payload(await http.get("me/changes?after=5&limit=1")) == store.read_sync.return_value
    store.read_sync.return_value = dict(cursor=6, reset=True, more=False, changes=rows)
    assert payload(await http.get("me/changes?after=999&limit=100")) == store.read_sync.return_value


async def test_joint_history_removal_is_identifiable_in_full_pull_delta_and_replayed_edit(http, store):
    erased = change("analysis", ISSUE, None, 12) | dict(history_deleted=True)
    cleared = change("analysis", "02026143", None, 10)
    sheet = change("sheet", ISSUE, None, 3) | dict(removed=True)
    for path, reset in (("me/changes", True), ("me/changes?after=9", False)):
        store.read_sync.return_value = dict(cursor=12, reset=reset, more=False, changes=[erased, cleared, sheet])
        assert payload(await http.get(path)) == store.read_sync.return_value
    store.write_sync.return_value = dict(revision=4, replayed=True, change=erased)
    replay = await http.put(ANALYSIS_PATH, json=BASE_WRITE | dict(value=ANALYSIS))
    assert payload(replay) == store.write_sync.return_value
    for bad in (sheet, change("analysis", ISSUE, SAVED)):
        store.read_sync.return_value = dict(cursor=12, reset=True, more=False,
                                           changes=[bad | dict(history_deleted=True)])
        rejected(await http.get("me/changes"), 500, "INTERNAL_ERROR")


@pytest.mark.parametrize(("path", "entity", "key", "value"), [
    (DRAFT_PATH, "draft", ISSUE, DRAFT),
    (DRAFT_PATH, "draft", ISSUE, DRAFT | dict(pick=PICK | dict(blue=8), origin="ai")),
    (FAVORITE_PATH, "favorite", FAVORITE_ID, FAVORITE),
    (ANALYSIS_PATH, "analysis", ISSUE, ANALYSIS),
])
async def test_write_and_delete_share_session_and_replay_does_not_restore_content(http, store, path, entity, key, value):
    result = change(entity, key, SAVED if value is ANALYSIS else value)
    store.write_sync.return_value = dict(revision=4, replayed=False, change=result)
    body = {**BASE_WRITE, "value": {**value, "name": "  周末 "} if value is FAVORITE else value}
    assert payload(await http.put(path, json=body)) == store.write_sync.return_value
    store.write_sync.assert_called_once_with(store, USER.user_id, entity, key,
                                            request_id=UUID(body["request_id"]), base_version=3, value=value)
    deleted = change(entity, key, None, 5)
    store.write_sync.return_value = dict(revision=5, replayed=False, change=deleted)
    remove = dict(request_id=str(uuid4()), base_version=4, value=None)
    assert payload(await http.put(path, json=remove)) == store.write_sync.return_value
    store.write_sync.assert_called_with(store, USER.user_id, entity, key,
                                       request_id=UUID(remove["request_id"]), base_version=4, value=None)
    store.write_sync.return_value = dict(revision=4, replayed=True, change=deleted)
    assert payload(await http.put(path, json=body)) == store.write_sync.return_value
    assert store.write_sync.call_args_list[0] == store.write_sync.call_args_list[-1]


async def test_draft_version_is_only_supported_on_confirmation(http, store):
    body = {**BASE_WRITE, **PICK, "origin": "manual", "draft_version": 8}
    sheet = dict(code=ISSUE, draw_date=date(2026, 12, 10), version=4, closed=False,
                 picks=[dict(id=uuid4(), origin="manual", **PICK)])
    store.write.return_value = dict(sheet=sheet, revision=9, replayed=False, accepted_at=datetime.now(timezone.utc))
    assert payload(await http.post(PICKS, json=body))["revision"] == 9
    store.write.assert_called_once_with(USER.user_id, ISSUE, action="add", request_id=UUID(body["request_id"]),
                                        base_version=3, pick_id=None, draft_version=8, origin="manual", **PICK)
    rejected(await http.put(PICKS + "/" + str(uuid4()), json=body))
    for version in [False, 0, -1, "8", 2**53]:
        rejected(await http.post(PICKS, json={**body, "draft_version": version}))
    assert store.write.call_count == 1
    store.write.side_effect = SheetError("DRAFT_CONFLICT")
    rejected(await http.post(PICKS, json=body), 409, "DRAFT_CONFLICT")


@pytest.mark.parametrize("case", ["anonymous", "missing", "duplicate", "other_account", "expired", "other_host"])
async def test_private_reads_and_writes_require_same_browser_session(http, auth, store, case):
    if case == "anonymous":
        http.cookies.clear()
        http.headers["X-CSRF-Token"] = (await http.get("session")).json()["csrf"]
    elif case == "missing":
        del http.headers["X-CSRF-Token"]
    elif case == "duplicate":
        http.headers = list(http.headers.items()) + [("X-CSRF-Token", http.headers["X-CSRF-Token"])]
    elif case == "other_account":
        token = secrets.token_urlsafe(32)
        auth.store.session.side_effect = {token: Identity(uuid4(), "ann@example.org")}.get
        http.cookies.set(auth.session_name, token)
    elif case == "expired":
        auth.store.session.side_effect = lambda _: None
    else:
        http.headers["Host"] = "other.example"
    rejected(await http.get("me/changes"), 403, "SESSION_CHANGED")
    rejected(await http.post("me/imports", json=IMPORT), 403, "SESSION_CHANGED")
    for path in (DRAFT_PATH, FAVORITE_PATH, ANALYSIS_PATH):
        rejected(await http.put(path, json={**BASE_WRITE, "value": None}), 403, "SESSION_CHANGED")
    assert not store.mock_calls


async def test_sync_request_shape_and_origin(http, store):
    for query in ("after=1&after=2", "after=-1", "after=0.0", "after=01", "after=9007199254740992",
                  "limit=101", "limit=0", "limit=1&limit=1", "limit=1.0", "user_id=other"):
        rejected(await http.get("me/changes?" + query))
    body = {**BASE_WRITE, "value": None}
    for path in (DRAFT_PATH + "?user_id=other", "me/drafts/abc", "me/analyses/11a", "me/favorites/42"):
        rejected(await http.put(path, json=body))
    for bad in ({"user_id": str(uuid4())}, {"base_version": False}, {"base_version": -1},
                {"request_id": "invalid"}, {"value": {}}):
        rejected(await http.put(DRAFT_PATH, json={**body, **bad}))
    rejected(await http.put(FAVORITE_PATH, json=BASE_WRITE))
    http.headers["Origin"] = ORIGIN + ".elsewhere"
    rejected(await http.put(ANALYSIS_PATH, json=body), 403, "SESSION_CHANGED")
    assert not store.mock_calls


@pytest.mark.parametrize("bad", [
    {"pick": {"reds": [2, 1], "blue": 1}}, {"locked": {"reds": [4], "blue": None}},
    {"locked": {"reds": [], "blue": 1}}, {"excluded": {"reds": [2], "blues": []}},
    {"excluded": {"reds": [], "blues": [1, 1]}}, {"pick": {"reds": [2], "blue": 16}},
    {"pick": {"reds": [True, 2], "blue": None}}, {"origin": "candidate"}, {"origin": "ai", "message": "private"},
    {"origin": "ai", "pick": PICK},  # The suggested blue is excluded.
    {"pick": {"reds": [], "blue": None}, "locked": {"reds": [], "blue": None},
     "excluded": {"reds": [], "blues": []}},
])
async def test_draft_rules_are_checked_before_storage(http, store, bad):
    rejected(await http.put(DRAFT_PATH, json={**BASE_WRITE, "value": {**DRAFT, **bad}}))
    assert not store.mock_calls


@pytest.mark.parametrize("bad", [
    {"name": "  "}, {"name": "a" * 25}, {"name": "a\0b"}, {"name": 7}, {"blue": "16"},
    {"name": "🍊" * 13}, {"name": "\ufeff"},
    {"reds": [1, 1, 2, 3, 4, 5]}, {"reds": [1, 2, 3, 4, 5]}, {"id": str(uuid4())},
])
async def test_favorite_requires_a_valid_ticket_and_label(http, store, bad):
    rejected(await http.put(FAVORITE_PATH, json={**BASE_WRITE, "value": {**FAVORITE, **bad}}))
    assert not store.mock_calls


@pytest.mark.parametrize("bad", [
    {"updatedAt": 0}, {"marks": []}, {"connected": "false"}, {"startCode": "now"},
    {"marks": [{**LINE, "b": POINT}]}, {"marks": [{**CIRCLE, "b": POINT}]},
    {"marks": [{**CIRCLE, "id": "local"}]}, {"marks": [{**CIRCLE, "a": {**POINT, "n": 17}}]},
    {"marks": [CIRCLE, {**LINE, "id": CIRCLE["id"]}]},
    {"marks": [LINE, {**LINE, "id": str(uuid4()), "a": LINE["b"], "b": POINT}]},
])
async def test_mark_shape_and_coordinates_are_checked_before_storage(http, store, bad):
    rejected(await http.put(ANALYSIS_PATH, json={**BASE_WRITE, "value": {**ANALYSIS, **bad}}))
    assert not store.mock_calls


async def test_sync_failures_never_include_storage_details(http, store, caplog):
    # An invalid response must never expose deleted content or a payload from
    # a different record type. No diagnostics are sent to the client.
    for invalid in ({**change("draft", ISSUE, DRAFT), "removed": True},
                    change("analysis", ISSUE, FAVORITE), change("sheet", ISSUE, SAVED)):
        store.read_sync.return_value = dict(cursor=5, reset=True, more=False, changes=[invalid])
        rejected(await http.get("me/changes"), 500, "INTERNAL_ERROR")
    store.write_sync.side_effect = SheetError("INVALID_SYNC")
    rejected(await http.put(ANALYSIS_PATH, json={**BASE_WRITE, "value": ANALYSIS}), 422, "INVALID_SYNC")
    store.write_sync.side_effect = SheetError("VERSION_CONFLICT")
    rejected(await http.put(FAVORITE_PATH, json={**BASE_WRITE, "value": FAVORITE}), 409, "VERSION_CONFLICT")
    store.write_sync.side_effect = SheetError("ANALYSIS_DELETED")
    rejected(await http.put(ANALYSIS_PATH, json={**BASE_WRITE, "value": ANALYSIS}), 409, "ANALYSIS_DELETED")
    store.read_sync.side_effect = RuntimeError(USER.email)
    rejected(await http.get("me/changes"), 500, "INTERNAL_ERROR")
    assert USER.email not in caplog.text


def receipt():
    return dict(operation_id=UUID(IMPORT["request_id"]), replayed=False, revision=4, imported=2, skipped=3,
                items=[
                    dict(kind="pick", local_id=IMPORT["picks"][0]["id"], status="closed"),
                    dict(kind="draft", local_id=IMPORT["drafts"][0]["id"], status="conflict"),
                    dict(kind="favorite", local_id=FAVORITE_ID, status="duplicate"),
                    dict(kind="mark", local_id=CIRCLE["id"], status="imported"),
                    dict(kind="mark", local_id=LINE["id"], status="imported"),
                ])


async def test_import_returns_ordered_results_without_numbers(http, store):
    store.write_import.return_value = receipt()
    first = payload(await http.post("me/imports", json=IMPORT))
    assert first == receipt() | dict(operation_id=IMPORT["request_id"])
    service, user, body = store.write_import.call_args.args
    assert service is store and user == USER.user_id and body.model_dump(mode="json") == IMPORT
    store.write_import.return_value = receipt() | dict(replayed=True)
    assert payload(await http.post("me/imports", json=IMPORT)) == first | dict(replayed=True)
    store.write_import.side_effect = SheetError("IMPORT_RECEIPT_UNAVAILABLE")
    response = await http.post("me/imports", json=IMPORT)
    rejected(response, 409, "IMPORT_RECEIPT_UNAVAILABLE")
    assert IMPORT["source_id"] not in response.text and FAVORITE["name"] not in response.text
    store.write_import.reset_mock()
    rejected(await http.post("me/imports?user_id=other", json=IMPORT))
    http.headers["Origin"] = ORIGIN + ".elsewhere"
    rejected(await http.post("me/imports", json=IMPORT), 403, "SESSION_CHANGED")
    store.write_import.assert_not_called()


@pytest.mark.parametrize("bad", [
    dict(imported=0, skipped=5), dict(skipped=0), dict(replayed=1),
    dict(items=[dict(kind="pick", local_id=FAVORITE_ID, status="unexpected")]),
    dict(items=[dict(kind="favorite", local_id=FAVORITE_ID, status="duplicate", value=FAVORITE)]),
])
async def test_import_rejects_inconsistent_receipts(http, store, bad):
    store.write_import.return_value = receipt() | bad
    response = await http.post("me/imports", json=IMPORT)
    rejected(response, 500, "INTERNAL_ERROR")
    assert FAVORITE_ID not in response.text and FAVORITE["name"] not in response.text


@pytest.mark.parametrize("invalid", [
    dict(source_id="guest"), dict(base_version=True), dict(user_id=str(USER.user_id)), dict(memory=True),
    dict(picks=[], drafts=[], favorites=[], analyses=[]), dict(candidates=[PICK]),
    dict(picks=[{**IMPORT["picks"][0], "reds": PICK["reds"][::-1]}]),
    dict(drafts=[{**IMPORT["drafts"][0], "mode": "overwrite"}]),
    dict(drafts=[{**IMPORT["drafts"][0], "issue": "20"}]),
    dict(drafts=[{**IMPORT["drafts"][0], "value": {**DRAFT, "locked": PICK}}]),
    dict(analyses=[dict(issue=ISSUE, value=SAVED)]), dict(analyses=IMPORT["analyses"] * 2),
    dict(analyses=[*IMPORT["analyses"], dict(issue="22", value=ANALYSIS)]),
    dict(picks=IMPORT["picks"] * 2), dict(favorites=IMPORT["favorites"] * 2),
    dict(favorites=[dict(id=str(uuid4()), value=FAVORITE) for _ in range(501)]),
])
async def test_import_checks_complete_batch_before_storage(http, store, invalid):
    rejected(await http.post("me/imports", json={**IMPORT, **invalid}))
    store.write_import.assert_not_called()
