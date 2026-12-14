import json
from datetime import date, datetime, timedelta
from pathlib import Path

import pytest

from app.ingest import Approval, Batch, Calendar, reconcile
from app.publication import read_current
from app.service import View
from app.source import configured_feed
from app.sync import pause_result, read_input, synchronize

INPUT = Path(__file__).resolve().parents[1] / "examples" / "incoming.json"
EXAMPLE = json.loads(INPUT.read_text(encoding="utf8"))
NOW = datetime.fromisoformat(EXAMPLE["observed_at"]) + timedelta(minutes=1)
RESULT = EXAMPLE["results"][-1]
DIGEST = "a" * 64


def batch(**values):
    return Batch.model_validate_json(json.dumps({**EXAMPLE, **values}))


def test_unordered_results_duplicate_source_and_omission_do_not_claim_new_versions():
    other = {**RESULT, "source_ref": "test:second", "reds": RESULT["reds"][::-1]}
    repeated = batch(issues=EXAMPLE["issues"] * 2, results=[*EXAMPLE["results"], other])
    first, events = reconcile(None, repeated, NOW, DIGEST)
    assert sum(e["action"] == "duplicate" for e in events) == 1
    retry, _ = reconcile(first, batch(issues=[], results=[other]), NOW, DIGEST)
    assert retry is first
    assert len(retry.issues) == 3
    revision, = retry.issues[-1].revisions
    assert revision.source_digest == DIGEST and revision.reds == RESULT["reds"]


def test_invalid_row_and_conflict_affect_only_their_own_issue():
    invalid = {**EXAMPLE["results"][0], "blue": True}
    other = {**RESULT, "source_ref": "test:changed", "blue": 8}
    rows = [invalid, EXAMPLE["results"][1], RESULT, other, {"code": "999"}]
    snap, events = reconcile(None, batch(results=rows), NOW, DIGEST)
    assert [d.result_state for d in snap.issues] == ["review", "verified", "review"]
    assert "unknown_issue" in {e["action"] for e in events}
    assert [d.review_reason for d in snap.issues] == ["invalid", None, "conflict"]
    retry, _ = reconcile(snap, batch(), NOW, DIGEST)
    assert retry.issues[0].result_state == "verified"  # first valid delivery
    assert retry.issues[2].result_state == "review"  # conflict requires human evidence
    assert not retry.issues[2].revisions


def test_reconfirming_original_keeps_revision_and_late_disputes_do_not_reopen():
    snap, _ = reconcile(None, batch(), NOW, DIGEST)
    different = batch(issues=[], results=[{**RESULT, "blue": 16}])
    review, _ = reconcile(snap, different, NOW, DIGEST)
    assert snap.issues[-1].result_state == "verified"  # no mutation of published objects
    assert View(review, NOW).history[-1].blue is None
    approved, _ = reconcile(review, batch(issues=[], results=[RESULT]), NOW, DIGEST,
                            approval=Approval(RESULT["code"], 2, "核查原公告"))
    assert approved.generation == 3
    assert approved.issues[-1].active_version == 1
    assert View(approved, NOW).history[-1].blue == RESULT["blue"]
    unchanged, events = reconcile(approved, different, NOW, DIGEST)
    assert unchanged is approved and events[0]["action"] == "stale"


@pytest.mark.parametrize("correct", [False, True])
def test_pause_survives_scheduled_import_and_requires_fresh_single_issue_evidence(tmp_path, correct):
    store = tmp_path / "draws"
    source = tmp_path / "in.json"
    first, second = EXAMPLE["results"][-2:]
    code = first["code"]
    start = datetime.fromisoformat("2026-12-11T12:00:00+08:00")
    plans = [
        dict(plan, schedule_state="verified", schedule_source="test:calendar",
             selection_from=start_date + "T17:00:00+08:00", cutoff_at=plan["draw_date"] + "T17:00:00+08:00")
        for plan, start_date in zip(EXAMPLE["issues"][-2:], ["2026-12-08", "2026-12-10"])
    ]
    source.write_text(batch(issues=plans, results=[first], observed_at=start.isoformat()).model_dump_json())
    synchronize(source, store, clock=lambda: start)
    original = read_current(store)
    paused_at = start + timedelta(minutes=10)
    with pytest.raises(ValueError, match="暂停时间"):
        pause_result(store, code, 1, "核查", clock=lambda: start - timedelta(seconds=1))
    for unknown_or_pending in ("0000", second["code"]):
        with pytest.raises(ValueError, match="只能暂停"):
            pause_result(store, unknown_or_pending, 1, "核查", clock=lambda: paused_at)
    pause_result(store, code, 1, "核查", clock=lambda: paused_at)
    paused = read_current(store)
    assert View(paused, paused_at).current == View(original, start).current
    assert paused.issues[0].sealed_at == original.issues[0].sealed_at
    assert paused.issues[0].cutoff_at == original.issues[0].cutoff_at
    assert paused.issues[0].review_reason == "conflict"
    stale = synchronize(source, store, scheduled=True, clock=lambda: paused_at)
    assert stale["status"] == "unchanged" and stale["events"][0]["action"] == "stale"

    # The next draw may publish while the disputed one remains hidden.
    noon = NOW.replace(hour=12)
    different = {**first, "blue": 9}
    source.write_text(batch(issues=[], results=[different, second]).model_dump_json())
    report = synchronize(source, store, scheduled=True, clock=lambda: noon)
    assert report["generation"] == 3 and report["events"][0]["action"] == "awaiting_approval"
    held = read_current(store)
    assert held.issues[0] == paused.issues[0]
    assert held.issues[1].result_state == "verified"
    confirmed = different if correct else first
    approval = Approval(code, 3, "已核查")
    source.write_text(batch(issues=[], results=[confirmed], observed_at=start.isoformat()).model_dump_json())
    with pytest.raises(ValueError, match="复核材料早于"):
        synchronize(source, store, approval=approval, clock=lambda: noon)
    source.write_text(batch(issues=[], results=[confirmed]).model_dump_json())
    with pytest.raises(ValueError, match="当前发布版本"):
        synchronize(source, store, approval=Approval(code, 2, "已核查"), clock=lambda: noon)
    with pytest.raises(ValueError, match="定时任务"):
        synchronize(source, store, approval=approval, scheduled=True, clock=lambda: noon)
    assert read_current(store) == held
    synchronize(source, store, approval=approval, clock=lambda: noon)
    restored = read_current(store)
    assert restored.generation == 4 and restored.issues[1] == held.issues[1]
    assert restored.issues[0].revisions[0] == original.issues[0].revisions[0]
    row = View(restored, noon).history[0]
    assert row.result_state == "verified" and row.blue == confirmed["blue"]
    assert row.version == (2 if correct else 1)


def test_verified_window_uses_server_time_and_does_not_reopen():
    issue = {**EXAMPLE["issues"][-1], "previous_code": None, "schedule_state": "verified",
             "selection_from": "2026-12-10T17:00:00+08:00", "cutoff_at": "2026-12-13T17:00:00+08:00",
             "schedule_source": "test:calendar"}
    cutoff = datetime.fromisoformat(issue["cutoff_at"])
    before = cutoff - timedelta(milliseconds=1)
    pending, events = reconcile(None, batch(observed_at=before.isoformat(), issues=[issue], results=[RESULT]),
                                before, DIGEST)
    assert events[0]["action"] == "not_due"
    assert View(pending, before).current.code == RESULT["code"]
    assert View(pending, cutoff).current is None
    assert View(pending, cutoff).history[-1].reds == []
    with pytest.raises(ValueError, match="重开"):
        reconcile(pending, batch(issues=[{**issue, "cutoff_at": "2026-12-13T19:00:00+08:00"}]), NOW, DIGEST)
    final, _ = reconcile(pending, batch(issues=[], results=[RESULT]), NOW, DIGEST)
    assert View(final, NOW).history[0].blue == RESULT["blue"]


def test_implicit_gap_or_cancelled_day_cannot_publish():
    wrong_link = {**EXAMPLE["issues"][1], "previous_code": "2026114"}
    with pytest.raises(ValueError, match="跨过"):
        reconcile(None, batch(issues=[EXAMPLE["issues"][0], wrong_link]), NOW, DIGEST)
    day = date.fromisoformat(RESULT["draw_date"])
    with pytest.raises(ValueError, match="开奖日历"):
        reconcile(None, batch(), NOW, DIGEST, Calendar(cancelled=(day,)))
    with pytest.raises(ValueError):
        Calendar(extra=(day,), cancelled=(day,))


def test_holiday_gap_and_year_rollover_do_not_require_numeric_successor():
    dates = ["2026-09-29", "2026-10-06", "2026-12-31", "2027-01-03"]
    issues = [{"code": code, "previous_code": prev, "sort_key": i, "draw_date": dates[i]}
              for i, (code, prev) in enumerate([("113", None), ("114", "113"), ("151", None), ("001", "151")])]
    snap, _ = reconcile(None, batch(issues=issues, results=[]), NOW, DIGEST)
    assert [row.previous_code for row in snap.issues] == [None, "113", None, "151"]


@pytest.mark.parametrize("value", ["2026-12-14T07:00:00", 1, "2026-12-16T01:00:00+08:00"])
def test_invalid_clock_rejected(value):
    with pytest.raises(ValueError):
        reconcile(None, batch(observed_at=value), NOW, DIGEST)


def test_input_backoff_is_bounded_and_malformed_json_is_not_retried(tmp_path):
    path = tmp_path / "in.json"
    delays = []
    with pytest.raises(FileNotFoundError):
        read_input(path, sleep=delays.append)
    assert delays == [1, 2]
    path.write_bytes(b"{")
    with pytest.raises(ValueError):
        read_input(path, sleep=delays.append)
    assert delays == [1, 2]


def test_transient_io_failure_recovers_without_an_extra_generation(tmp_path):
    path = tmp_path / "late.json"
    batch, _, attempts = read_input(path, sleep=lambda _: path.write_bytes(INPUT.read_bytes()))
    assert attempts == 2 and batch.observed_at.isoformat() == EXAMPLE["observed_at"]


def test_timer_skip_backfill_and_api_source(tmp_path, monkeypatch):
    store = tmp_path / "draws"
    holiday = datetime.fromisoformat("2026-10-01T21:30:00+08:00")
    report = synchronize(tmp_path / "missing.json", store, scheduled=True, clock=lambda: holiday)
    assert report["status"] == "skipped" and not store.exists()
    noon = NOW.replace(hour=12)
    synchronize(INPUT, store, scheduled=True, clock=lambda: noon)
    monkeypatch.delenv("SHICAI_SAMPLE_PHASE", raising=False)
    monkeypatch.delenv("SHICAI_SNAPSHOT", raising=False)
    monkeypatch.setenv("SHICAI_STORE", str(store))
    assert configured_feed().read() == read_current(store)
    monkeypatch.setenv("SHICAI_SAMPLE_PHASE", "before")
    with pytest.raises(ValueError):
        configured_feed()
