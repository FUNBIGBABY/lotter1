import json
from datetime import datetime, timedelta
from pathlib import Path

import httpx
import pytest
from pydantic import ValidationError

from app.main import create_app
from app.models import Snapshot
from app.service import ApiError, View
from app.source import FIXTURES, Feed, configured_feed, sample_feed, snapshot_feed

EXAMPLE = Path(__file__).resolve().parents[1] / "examples" / "history.json"
SCENARIOS = json.loads((FIXTURES / "scenarios.json").read_text(encoding="utf8"))


def archive():
    return json.loads(EXAMPLE.read_text(encoding="utf8"))


def parse(data):
    return Snapshot.model_validate_json(json.dumps(data))


@pytest.mark.parametrize("numbers", [
    *SCENARIOS["invalidResults"].values(), {"blue": True}, {"blue": "8"},
    {"reds": [1, 2, 3, 4, 5, 6.5]},
])
def test_invalid_results_cannot_be_loaded(numbers):
    data = archive()
    data["issues"][-1]["revisions"][0].update(numbers)
    with pytest.raises(ValidationError):
        parse(data)


@pytest.mark.parametrize("patch", [
    {"code": "2026142"}, {"code": "第143期"}, {"previous_code": "2026143"},
    {"previous_code": "2026114"}, {"sort_key": 1}, {"draw_date": "2026-01-01"},
    {"sealed_at": None}, {"schedule_state": "verified"}, {"result_state": "pending"},
    {"active_version": 2}, {"sealed_at": "2026-12-13T20:15:00"},
])
def test_invalid_publication(patch):
    data = archive()
    data["issues"][-1].update(patch)
    with pytest.raises(ValidationError):
        parse(data)


def test_cyclic_predecessors_and_overlapping_windows():
    data = archive()
    data["issues"][1]["previous_code"] = "2026143"
    with pytest.raises(ValidationError):
        parse(data)
    data = sample_feed("waiting").read().model_dump(mode="json")
    data["issues"][-1]["selection_from"] = "2026-12-10T16:59:59+08:00"
    with pytest.raises(ValidationError):
        parse(data)


def test_hidden_or_suspended_schedule_preserves_other_rows_without_joining():
    data = archive()
    hidden = data["issues"][1]
    hidden.update(schedule_state="suspended", sealed_at=None, revisions=[], active_version=None,
                  result_state="pending")
    snap = parse(data)
    view = View(snap, snap.published_at)
    assert view.current is None
    assert [d.code for d in view.history] == ["2026114", "2026143"]
    assert view.history[-1].gap_before and view.history[-1].previous_code is None


def test_disputed_version_remains_private():
    data = archive()
    data["issues"][-1]["result_state"] = "review"
    snap = parse(data)
    row = View(snap, snap.published_at).history[-1]
    assert row.result_state == "review" and row.version is None
    assert not row.reds and row.blue is None
    assert snap.issues[-1].revisions[0].blue == 14
    assert "source_ref" not in row.model_dump_json()


def test_replay_uses_archive_order_and_bounds_the_window_before_the_target():
    data = sample_feed().read().model_dump()
    rows = data["issues"]
    first = rows[0]
    rows[:0] = [
        dict(first, sort_key=-2, code="991", draw_date=first["draw_date"] - timedelta(days=6)),
        dict(first, sort_key=-1, code="992", draw_date=first["draw_date"] - timedelta(days=3),
             previous_code="991"),
    ]
    first["previous_code"] = "992"
    # Neither numeric nor text ordering agrees with the snapshot.
    rows[-2]["code"] = rows[-1]["previous_code"] = "01"
    snap = Snapshot.model_validate(data)
    view = View(snap, snap.published_at)
    target, history = view.replay_history("01")
    assert target.previous_code == "2026141"
    assert len(history) == 100
    assert history[0].code == "992" and history[-1].code == "2026141"
    assert view.replay_history("991")[1] == []
    draw, following = view.reveal("2026141", snap.generation)
    assert draw.code == "2026141" and following == target
    assert view.reveal("01", snap.generation)[1] is None


@pytest.mark.parametrize("reason", ["gap", "review", "pending", "hidden"])
def test_replay_never_skips_an_unavailable_successor(reason):
    data = archive()
    previous, middle, later = data["issues"]
    if reason != "gap":
        middle["previous_code"] = previous["code"]
        middle["result_state"] = "review" if reason == "review" else "pending"
        if reason in ("pending", "hidden"):
            middle.update(revisions=[], active_version=None)
        if reason == "hidden":
            middle.update(schedule_state="suspended", sealed_at=None)
    snap = parse(data)
    view = View(snap, snap.published_at)
    assert view.reveal(previous["code"], snap.generation)[1] is None
    assert view.reveal(later["code"], snap.generation)[1] is None


def test_replay_preserves_gaps_and_hides_disputed_or_pending_numbers():
    data = sample_feed().read().model_dump()
    rows = data["issues"]
    rows[-4].update(result_state="pending", revisions=[], active_version=None)
    rows[-3].update(result_state="review", previous_code=None)
    rows[-2].update(previous_code=None)
    snap = Snapshot.model_validate(data)
    view = View(snap, snap.published_at)
    label, history = view.replay_history("2026142")
    assert label.gap_before and label.previous_code is None and history[-1].gap_before
    assert [row.result_state for row in history[-2:]] == ["pending", "review"]
    for row in history[-2:]:
        assert row.version is None and row.result_checked_at is None
        assert row.reds == [] and row.blue is None
        with pytest.raises(ApiError) as denied:
            view.replay_history(row.code)
        assert denied.value.status == 404
        with pytest.raises(ApiError) as denied:
            view.reveal(row.code, snap.generation)
        assert denied.value.status == 404


def test_year_boundary_uses_explicit_predecessor_not_arithmetic():
    data = archive()
    data["issues"] = data["issues"][-2:]
    data["published_at"] = "2027-01-06T09:00:00+08:00"
    for i, (record, expected) in enumerate(zip(data["issues"], SCENARIOS["holidayAndNewYear"])):
        record.update(code=expected["code"], draw_date=expected["date"],
                      previous_code=expected["previousCode"] if i else None,
                      sealed_at=data["published_at"])
        record["revisions"][0].update(checked_at=data["published_at"], source_ref="test",
                                      reds=expected["reds"], blue=expected["blue"])
    snap = parse(data)
    view = View(snap, snap.published_at)
    old, new = view.select("2026150", "2027001", 1)
    assert new.previous_code == old.code and not new.gap_before
    draw, following = view.reveal(old.code, 1)
    assert draw == old and following == view.replay_history(new.code)[0]


def test_frozen_clock_cannot_read_a_future_snapshot():
    snap = parse(archive())
    with pytest.raises(ApiError) as exc:
        View(snap, snap.published_at - timedelta(microseconds=1))
    assert exc.value.status == 503


def test_configured_source_cannot_mix_test_time_and_snapshot(monkeypatch):
    monkeypatch.setenv("SHICAI_SNAPSHOT", str(EXAMPLE))
    monkeypatch.setenv("SHICAI_SAMPLE_PHASE", "corrected")
    with pytest.raises(ValueError):
        configured_feed()
    monkeypatch.delenv("SHICAI_SAMPLE_PHASE")
    assert configured_feed().source == "snapshot"


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.mark.anyio
async def test_private_file_is_reread_once_per_request_and_never_replaced_by_preview(tmp_path):
    path = tmp_path / "private.json"
    source = snapshot_feed(path)
    now = datetime.fromisoformat(archive()["published_at"])
    feed = Feed("snapshot", source.read, lambda: now)
    transport = httpx.ASGITransport(app=create_app(feed))
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        for content in (None, "not JSON", '{"issues":[]}'):
            if content:
                path.write_text(content, encoding="utf8")
            res = await client.get("/api/v1/state")
            assert res.status_code == 503
            assert res.json()["error"]["code"] == "SNAPSHOT_UNAVAILABLE"
            assert "private.json" not in res.text and "2026143" not in res.text
        path.write_bytes(EXAMPLE.read_bytes())
        state = (await client.get("/api/v1/state")).json()
        assert state["source"] == "snapshot" and state["generation"] == 1
        assert state["current_issue"] is None and state["latest_draw"]["code"] == "2026143"
        query = {"from": "2026114", "to": "2026143", "generation": 1}
        rows = (await client.get("/api/v1/draws", params=query)).json()["draws"]
        assert [d["gap_before"] for d in rows] == [False, True, False]
        data = archive()
        data.update(generation=2)
        data["issues"][-1]["result_state"] = "review"
        path.write_text(json.dumps(data), encoding="utf8")
        res = await client.get("/api/v1/draws", params=query)
        assert res.status_code == 409 and res.json()["error"]["code"] == "STALE_GENERATION"
        updated = (await client.get("/api/v1/state")).json()
        assert updated["latest_draw"]["code"] == "2026142"
        assert updated["pending_issues"][0]["reds"] == []
