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


async def test_replay_keeps_answers_out_of_history_even_after_live_view_and_reveal():
    async with client(sample_feed("corrected")) as http:
        live = body(await http.get("/api/v1/state"))
        assert live["latest_draw"]["code"] == "2026142"
        path = "/api/v1/replay/2026142"
        history = body(await http.get(path + "/history"))
        assert set(history) == {"request_id", "source", "generation", "server_now", "target", "draws"}
        assert history["source"] == "sample" and history["generation"] == 3
        assert history["target"] == {
            "code": "2026142", "draw_date": "2026-12-10", "previous_code": "2026141", "gap_before": False,
        }
        past = body(await http.get("/api/v1/draws?from=2026043&to=2026141&generation=3"))
        assert history["draws"] == past["draws"] and len(history["draws"]) == 99

        reveal = body(await http.post(path + "/reveal?generation=3"))
        assert set(reveal) == {"request_id", "source", "generation", "server_now", "draw", "next_target"}
        assert reveal["next_target"] is None
        assert reveal["draw"] == live["latest_draw"]
        assert reveal["draw"]["version"] == 2
        assert len({history["request_id"], reveal["request_id"], live["request_id"]}) == 3
        again = body(await http.get(path + "/history"))
        assert again == {**history, "request_id": again["request_id"]}

        # A valid target can be followed by another verified draw.
        older = body(await http.get("/api/v1/replay/2026141/history"))
        assert len(older["draws"]) == 98 and older["draws"][-1]["code"] == "2026140"
        assert "next_target" not in older
        earlier = body(await http.post("/api/v1/replay/2026141/reveal?generation=3"))
        assert earlier["draw"] == history["draws"][-1]
        assert earlier["next_target"] == history["target"]
        first = body(await http.get("/api/v1/replay/2026043/history"))
        assert first["draws"] == [] and first["target"]["previous_code"] is None


@pytest.mark.parametrize("phase", ["before", "waiting"])
async def test_replay_stops_before_an_open_or_pending_draw(phase):
    async with client(sample_feed(phase)) as http:
        revealed = body(await http.post("/api/v1/replay/2026141/reveal?generation=1"))
        assert revealed["next_target"] is None
        assert revealed["draw"]["code"] == "2026141"


async def test_replay_rechecks_the_generation_before_disclosing_a_correction():
    feed = sample_feed("published")
    path = "/api/v1/replay/2026142"
    async with client(Feed("snapshot", lambda: feed.read(), lambda: feed.now())) as http:
        history = body(await http.get(path + "/history"))
        assert history["generation"] == 2
        feed = sample_feed("corrected")
        stale = body(await http.post(path + "/reveal?generation=2"), 409)
        assert set(stale) == {"request_id", "error"}
        assert stale["error"]["code"] == "STALE_GENERATION" and stale["error"]["retryable"]
        updated = body(await http.get(path + "/history"))
        assert updated["generation"] == 3 and updated["draws"] == history["draws"]
        assert updated["target"] == history["target"]
        reveal = body(await http.post(path + "/reveal?generation=3"))
        assert reveal["source"] == "snapshot" and reveal["draw"]["blue"] == 9


@pytest.mark.parametrize("phase, target", [
    ("before", "2026142"), ("before", "2026143"), ("waiting", "2026142"),
    ("waiting", "2026143"), ("waiting", "9999999"),
])
async def test_replay_excludes_open_future_pending_and_unknown_targets(phase, target):
    path = f"/api/v1/replay/{target}"
    async with client(sample_feed(phase)) as http:
        for res in (await http.get(path + "/history"), await http.post(path + "/reveal?generation=1")):
            data = body(res, 404)
            assert set(data) == {"request_id", "error"}
            assert data["error"]["code"] == "UNKNOWN_ISSUE"


@pytest.mark.parametrize("method, path, status, code", [
    ("GET", "replay/2026141/history?to=2026142", 422, "INVALID_QUERY"),
    ("GET", "replay/oops/history", 422, "INVALID_QUERY"),
    ("GET", "replay/2026141/reveal?generation=1", 405, "METHOD_NOT_ALLOWED"),
    ("POST", "replay/2026141/history", 405, "METHOD_NOT_ALLOWED"),
    ("POST", "replay/2026141/reveal", 422, "INVALID_QUERY"),
    ("POST", "replay/2026141/reveal?generation=1&generation=1", 422, "INVALID_QUERY"),
    ("POST", "replay/2026141/reveal?generation=1&target=2026142", 422, "INVALID_QUERY"),
    ("POST", "replay/2026141/reveal?generation=01", 422, "INVALID_QUERY"),
    ("POST", "replay/2026141/reveal?generation=0", 422, "INVALID_QUERY"),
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
