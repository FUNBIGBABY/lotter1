"""Exercise the CLI and the running application's view of the same temporary store."""

import json
import subprocess
import sys
from pathlib import Path

import httpx
import pytest

from app.main import create_app
from app.publication import read_current
from app.source import store_feed

API = Path(__file__).resolve().parents[1]
ISSUE = {"code": "2026143", "sort_key": 1, "previous_code": None, "draw_date": "2026-12-13"}
RESULT = {"code": ISSUE["code"], "draw_date": ISSUE["draw_date"], "source_ref": "test:one",
          "reds": [7, 15, 17, 21, 27, 30], "blue": 14}
BATCH = {"schema_version": 1, "observed_at": "2026-12-14T06:00:00+08:00",
         "issues": [ISSUE], "results": [RESULT]}


def sync(store, batch, *args, exit_code=0):
    path = store.parent / "incoming.json"
    path.write_text(batch if isinstance(batch, str) else json.dumps(batch), encoding="utf8")
    proc = subprocess.run(
        [sys.executable, "-X", "utf8", "-m", "app.sync", "--input", str(path),
         "--store", str(store), *args],
        cwd=API, capture_output=True, encoding="utf8", timeout=20,
    )
    assert proc.returncode == exit_code, (proc.stdout, proc.stderr)
    report = json.loads(proc.stdout)
    if exit_code == 1:
        assert report["status"] == "error" and report["message"]
    return report


def test_check_then_invalid_result_and_two_identical_deliveries(tmp_path):
    store = tmp_path / "draws"
    invalid = {**BATCH, "results": [{**RESULT, "reds": [7, 7, 17, 21, 27, 30]}]}
    assert sync(store, BATCH, "--check")["status"] == "would_publish"
    report = sync(store, invalid, "--check", exit_code=2)
    assert any(event["action"] == "invalid" for event in report["events"])
    assert not store.exists()

    sync(store, invalid)
    quarantined = read_current(store).issues[0]
    assert quarantined.result_state == "review" and not quarantined.revisions
    assert sync(store, BATCH)["status"] == "published"
    first = read_current(store)
    retry = sync(store, BATCH)
    assert retry["status"] == "unchanged" and retry["generation"] == first.generation
    assert read_current(store) == first
    assert len(first.issues) == len(first.issues[0].revisions) == 1
    assert first.issues[0].result_state == "verified"


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.mark.anyio
async def test_conflict_hides_result_until_version_checked_approval(tmp_path):
    store = tmp_path / "draws"
    transport = httpx.ASGITransport(app=create_app(store_feed(store)))
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as http:
        sync(store, BATCH)
        original = read_current(store)
        assert (await http.get("/api/v1/state")).json()["latest_draw"]["blue"] == 14

        correction = {**BATCH, "issues": [], "results": [{**RESULT, "blue": 9, "source_ref": "test:two"}]}
        sync(store, correction)
        review = read_current(store)
        assert review.issues[0].revisions == original.issues[0].revisions
        state = (await http.get("/api/v1/state")).json()
        assert state["latest_draw"] is None
        assert state["pending_issues"][0]["result_state"] == "review"
        query = {"from": ISSUE["code"], "to": ISSUE["code"], "generation": review.generation}
        row = (await http.get("/api/v1/draws", params=query)).json()["draws"][0]
        assert state["pending_issues"] == [row]
        assert row["blue"] is None and row["reds"] == [] and row["version"] is None
        assert row["result_checked_at"] is None

        approval = ("--approve", ISSUE["code"], "--reason", "测试复核依据", "--expected-generation")
        sync(store, correction, *approval, str(original.generation), exit_code=1)
        assert read_current(store) == review
        sync(store, correction, *approval, str(review.generation))
        revisions = read_current(store).issues[0].revisions
        assert revisions[:-1] == original.issues[0].revisions
        assert revisions[-1].reason == "测试复核依据"
        assert (await http.get("/api/v1/draws", params=query)).status_code == 409
        updated = (await http.get("/api/v1/state")).json()["latest_draw"]
        assert (updated["version"], updated["blue"]) == (2, 9)


def test_invalid_json_unknown_predecessor_and_cycle_leave_current_untouched(tmp_path):
    store = tmp_path / "draws"
    sync(store, BATCH)
    previous = read_current(store)
    earlier = {"code": "2026142", "draw_date": "2026-12-10", "sort_key": 0, "previous_code": "2026143"}
    for batch in (
        '{"schema_version":',
        {**BATCH, "issues": [{**ISSUE, "previous_code": "2026140"}]},
        {**BATCH, "issues": [earlier, {**ISSUE, "previous_code": earlier["code"]}]},
    ):
        sync(store, batch, exit_code=1)
        assert read_current(store) == previous
