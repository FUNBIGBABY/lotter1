from datetime import datetime
from uuid import UUID

import httpx
import pytest

from app import contract
from app.main import create_app
from app.source import Feed, sample_feed

pytestmark = pytest.mark.anyio


@pytest.fixture
def anyio_backend():
    return "asyncio"


def client(feed: Feed) -> httpx.AsyncClient:
    transport = httpx.ASGITransport(app=create_app(feed))
    return httpx.AsyncClient(transport=transport, base_url="http://test")


def body(response: httpx.Response, status: int = 200):
    assert response.status_code == status
    assert response.headers["cache-control"] == "no-store"
    data = response.json()
    assert response.headers["x-request-id"] == data["request_id"]
    assert UUID(data["request_id"]).version == 4
    return data


def test_contract_matches_routes():
    assert contract.PATH.read_text(encoding="utf-8") == contract.schema_text()


async def test_unexpected_failures_keep_request_id_and_hide_internals():
    def broken():
        raise RuntimeError("private path")

    async with client(Feed("snapshot", broken, broken)) as http:
        res = await http.get("/api/v1/state")
        assert body(res, 500)["error"]["code"] == "INTERNAL_ERROR"
        assert "private path" not in res.text


@pytest.mark.parametrize("phase, instant, generation, current, latest, version, blue", [
    ("before", "2026-12-10T16:59:59.999+08:00", 1, "2026142", "2026141", 1, 1),
    ("waiting", "2026-12-10T17:00:00+08:00", 1, "2026143", "2026141", 1, 1),
    ("published", "2026-12-11T08:00:00+08:00", 2, "2026143", "2026142", 1, 8),
    ("corrected", "2026-12-11T08:15:00+08:00", 3, "2026143", "2026142", 2, 9),
])
async def test_state_and_history_at_each_event(phase, instant, generation, current, latest, version, blue):
    async with client(sample_feed(phase)) as http:
        state = body(await http.get("/api/v1/state"))
        now = datetime.fromisoformat(state["server_now"])
        assert now == datetime.fromisoformat(instant)
        issue = state["current_issue"]
        assert issue["code"] == current
        assert issue["schedule_state"] == "verified"
        assert datetime.fromisoformat(issue["selection_from"]) <= now < datetime.fromisoformat(issue["cutoff_at"])
        assert issue["result_state"] == "pending" and issue["reds"] == [] and issue["blue"] is None
        assert issue["version"] is None and issue["result_checked_at"] is None
        assert state["history_from"] == "2026043"
        assert state["history_to"] == issue["previous_code"]
        assert state["history_count"] == (99 if phase == "before" else 100)

        payload = body(await http.get("/api/v1/draws", params={
            "from": state["history_from"], "to": state["history_to"], "generation": generation,
        }))
        assert state["request_id"] != payload["request_id"]
        assert state["source"] == payload["source"] == "sample"
        assert state["generation"] == payload["generation"] == generation
        assert payload["current_code"] == current
        rows = payload["draws"]
        assert len(rows) == len({d["code"] for d in rows}) == state["history_count"]
        assert rows[0]["code"] == state["history_from"]
        assert rows[-1]["code"] == state["history_to"]
        assert all(d["code"] != current for d in rows)
        if phase == "waiting":
            pending = rows[-1]
            assert state["pending_issues"] == [pending]
            assert pending["result_state"] == "pending" and pending["version"] is None
            assert pending["reds"] == [] and pending["blue"] is None
            assert pending["result_checked_at"] is None
        else:
            assert state["pending_issues"] == []
        result = state["latest_draw"]
        assert result == rows[-2 if phase == "waiting" else -1]
        assert result["code"] == latest and result["result_state"] == "verified"
        assert result["version"] == version and result["blue"] == blue
        if latest == "2026142":
            assert result["reds"] == [1, 3, 5, 15, 21, 22]
            assert datetime.fromisoformat(result["result_checked_at"]) == now


async def test_correction_only_updates_the_affected_draw_and_its_check_time():
    # Both requests happen well after verification. The client needs the revision's
    # timestamp, not the time of the request or publication of a later snapshot.
    later = datetime.fromisoformat("2026-12-11T12:00:00+08:00")
    windows = []
    for phase in ("published", "corrected"):
        sample = sample_feed(phase)
        async with client(Feed(sample.source, sample.read, lambda: later)) as http:
            state = body(await http.get("/api/v1/state"))
            query = {"from": "2026141", "to": "2026142", "generation": state["generation"]}
            rows = body(await http.get("/api/v1/draws", params=query))["draws"]
            assert state["latest_draw"] == rows[-1]
            windows.append(rows)

    original, updated = windows
    assert original[0] == updated[0]
    assert original[0]["result_checked_at"] == "2026-12-08T22:00:00+08:00"
    assert original[1]["result_checked_at"] == "2026-12-11T08:00:00+08:00"
    assert updated[1]["result_checked_at"] == "2026-12-11T08:15:00+08:00"


async def test_latest_window_is_bounded_but_older_draws_remain_queryable():
    sample = sample_feed()
    # Once issue 143 closes the archive has 101 rows and no verified next issue.
    cutoff = sample.read().issues[-1].cutoff_at
    async with client(Feed(sample.source, sample.read, lambda: cutoff)) as http:
        state = body(await http.get("/api/v1/state"))
        assert state["current_issue"] is None
        assert (state["history_count"], state["history_from"], state["history_to"]) == (100, "2026044", "2026143")
        params = {"from": "2026043", "to": "2026043", "generation": state["generation"]}
        single = body(await http.get("/api/v1/draws", params=params))
        assert single["current_code"] is None
        assert [d["code"] for d in single["draws"]] == ["2026043"]
        params["to"] = "2026143"
        error = body(await http.get("/api/v1/draws", params=params), 400)
        assert error["error"]["code"] == "RANGE_TOO_LARGE"


@pytest.mark.parametrize("method, path, status, code", [
    ("GET", "draws?from=2026140&to=2026141&generation=2", 409, "STALE_GENERATION"),
    ("GET", "draws?from=2026141&to=2026140&generation=1", 400, "INVALID_RANGE"),
    ("GET", "draws?from=2026141&to=2026142&generation=1", 404, "UNKNOWN_ISSUE"),
    ("GET", "draws?from=2026143&to=2026143&generation=1", 404, "UNKNOWN_ISSUE"),
    ("GET", "draws?from=2026140&to=2026141", 422, "INVALID_QUERY"),
    ("GET", "draws?from=2026140&to=2026141&generation=0", 422, "INVALID_QUERY"),
    ("GET", "draws?from=2026140&to=2026141&generation=02", 422, "INVALID_QUERY"),
    ("GET", "draws?from=2026140&to=2026141&generation=2.0", 422, "INVALID_QUERY"),
    ("GET", "draws?from=2026140&to=2026141&generation=1.5", 422, "INVALID_QUERY"),
    ("GET", "draws?from=2026140&to=2026141&generation=9007199254740992", 422, "INVALID_QUERY"),
    ("GET", "draws?from=oops&to=2026141&generation=1", 422, "INVALID_QUERY"),
    ("GET", "draws?from=2026140&to=2026141&generation=1&generation=1", 422, "INVALID_QUERY"),
    ("GET", "draws?from=2026140&to=2026141&generation=1&extra=1", 422, "INVALID_QUERY"),
    ("GET", "state?clock=before", 422, "INVALID_QUERY"),
    ("GET", "unknown", 404, "NOT_FOUND"),
    ("POST", "state", 405, "METHOD_NOT_ALLOWED"),
])
async def test_error_envelope_and_no_unpublished_numbers(method, path, status, code):
    async with client(sample_feed("before")) as http:
        data = body(await http.request(method, "/api/v1/" + path), status)
        assert set(data) == {"request_id", "error"}
        error = data["error"]
        assert set(error) == {"code", "message", "retryable"}
        assert error["code"] == code
        assert error["retryable"] is (status == 409)
        assert error["message"] and "oops" not in error["message"]
