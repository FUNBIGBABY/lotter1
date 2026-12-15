"""Offline reconciliation and scheduling with synthetic, independently editable sources."""

from dataclasses import replace
from datetime import date, datetime, timedelta, timezone

import pytest

from app.ingest import Approval
from app.live_draws import DAYS, combine, next_check
from app.models import BEIJING
from app.official_sources import Draw, GX_URLS, SH_URL
from app.service import View

NOW = datetime(2026, 12, 15, 18, tzinfo=BEIJING)
MINUTE = timedelta(minutes=1)


def pages(*codes):
    gx = [Draw(code, DAYS[code], (1, 4, 9, 13, 16, 33), 5, GX_URLS[0], "a" * 64) for code in codes]
    return gx, [replace(row, source_ref=SH_URL, source_digest="b" * 64) for row in gx]


def test_initial_window_and_idempotent_recheck():
    pair = pages(*(f"2026{i:03}" for i in range(44, 144)))
    snapshot, issues = combine(None, pair, NOW)
    assert not issues and snapshot.generation == 1
    view = View(snapshot, NOW)
    assert len(view.history) == 100
    assert view.history[0].previous_code is None
    assert all(not r.gap_before and r.result_state == "verified" for r in view.history)
    assert view.history[-1].code == "2026143"
    revision = snapshot.issues[0].revisions[0]
    assert GX_URLS[0] in revision.source_ref and SH_URL in revision.source_ref
    assert len(revision.source_digest) == 64
    assert [r.code for r in snapshot.issues[-2:]] == ["2026144", "2026145"]
    assert view.current.code == "2026144"
    assert view.current.cutoff_at == NOW.replace(hour=20)
    pair[0][0] = replace(pair[0][0], source_digest="c" * 64)
    rechecked, issues = combine(snapshot, pair, NOW + MINUTE)
    assert rechecked == snapshot and not issues


@pytest.mark.parametrize("before,after,day", [
    ("2026019", "2026020", "2026-02-24"),
    ("2026113", "2026114", "2026-10-06"),
    ("2026151", "2027001", "2027-01-03"),
    ("2027014", "2027015", "2027-02-14"),
    ("2027113", "2027114", "2027-10-05"),
])
def test_windows_link_across_closures_and_reset_at_new_year(before, after, day):
    now = datetime.combine(DAYS[before] + timedelta(days=1), NOW.timetz())
    snapshot, issues = combine(None, pages(before), now)
    assert not issues
    window = View(snapshot, now).current
    assert (window.code, window.previous_code) == (after, before)
    assert window.draw_date == date.fromisoformat(day)
    assert window.selection_from == (now - timedelta(days=1)).replace(hour=20)
    assert window.cutoff_at == datetime.fromisoformat(day + "T20:00+08:00")


def test_stop_at_last_checked_year():
    now = datetime(2027, 12, 31, 10, tzinfo=BEIJING)
    snapshot, issues = combine(None, pages("2027151"), now)
    assert issues and View(snapshot, now).current is None
    assert len(snapshot.issues) == 1


def test_cutoff_switches_locally_but_result_requires_publication_time_and_two_sources():
    snapshot, _ = combine(None, pages("2026143"), NOW)
    cutoff = NOW.replace(hour=20)
    assert View(snapshot, cutoff - MINUTE).current.code == "2026144"
    assert View(snapshot, cutoff).current.code == "2026145"
    pair = pages("2026143", "2026144")
    release = datetime(2026, 12, 15, 13, 15, tzinfo=timezone.utc)
    for instant, data in [(release - MINUTE, pair), (release, (pair[0], pair[1][:-1]))]:
        waiting, issues = combine(snapshot, data, instant)
        assert waiting == snapshot and any("2026144" in i for i in issues)
        last = View(waiting, instant).history[-1]
        assert last.result_state == "pending" and last.reds == [] and last.blue is None
    published, issues = combine(snapshot, pair, release)
    assert published.generation == 2 and not issues
    assert View(published, release).history[-1].result_state == "verified"
    assert published.issues[-1].code == "2026146"


def test_missing_draw_does_not_create_false_link_and_can_be_backfilled():
    snapshot, issues = combine(None, pages("2026141", "2026143"), NOW)
    assert any("2026142" in issue for issue in issues)
    last = View(snapshot, NOW).history[-1]
    assert last.gap_before and last.previous_code is None
    fixed, issues = combine(snapshot, pages("2026141", "2026142", "2026143"), NOW + MINUTE)
    assert not issues and fixed.generation == 2
    assert fixed.issues[2].previous_code == "2026142"
    assert fixed.issues[2].revisions == snapshot.issues[1].revisions
    assert not View(fixed, NOW + MINUTE).history[-1].gap_before


def test_stale_source_does_not_rewind_history_or_open_closed_records():
    snapshot, _ = combine(None, pages("2026141", "2026142", "2026143"), NOW)
    stale, issues = combine(snapshot, pages("2026141"), NOW + MINUTE)
    assert stale == snapshot and issues
    future = NOW + timedelta(days=3)
    assert View(stale, future).current is None


def test_unresolved_gap_stays_visible_when_the_sources_have_moved_past_it():
    original, _ = combine(None, pages("2026139"), NOW - timedelta(days=10))
    pair = pages("2026143")
    latest, issues = combine(original, pair, NOW)
    assert issues and View(latest, NOW).history[-1].gap_before
    again, issues = combine(latest, pair, NOW + MINUTE)
    assert again == latest
    assert any("缺口" in i or "2026142" in i for i in issues)


def test_one_dispute_cannot_hide_other_results_or_be_cleared_by_an_unattended_fetch():
    pair = pages("2026141", "2026142", "2026143")
    pair[1][1] = replace(pair[1][1], reds=(1, 4, 9, 13, 17, 33))
    pending, issues = combine(None, pair, NOW)
    assert any("2026142" in issue for issue in issues)
    assert [r.result_state for r in View(pending, NOW).history] == ["verified", "review", "verified"]
    assert not pending.issues[1].revisions
    approval = Approval("2026142", pending.generation, "已核对两份更正公告")
    with pytest.raises(ValueError):
        combine(pending, pair, NOW + MINUTE, approval)
    agreed = pages("2026141", "2026142", "2026143")
    unchanged, issues = combine(pending, agreed, NOW + MINUTE)
    assert unchanged == pending and issues
    restored, issues = combine(pending, agreed, NOW + MINUTE, approval)
    assert not issues and restored.issues[1].result_state == "verified"
    assert restored.issues[1].revisions[0].reason == approval.reason


def test_later_correction_requires_current_generation_and_preserves_evidence():
    pair = pages("2026142", "2026143")
    original, _ = combine(None, pair, NOW)
    for rows in pair:
        rows[0] = replace(rows[0], blue=8)
    disputed, issues = combine(original, pair, NOW + MINUTE)
    assert issues and disputed.generation == 2
    assert disputed.issues[0].revisions == original.issues[0].revisions
    hidden = View(disputed, NOW + MINUTE).history[0]
    assert hidden.result_state == "review" and hidden.reds == [] and hidden.blue is None
    approved = Approval("2026142", disputed.generation, "核对更正后的蓝球")
    for invalid in (replace(approved, generation=1), replace(approved, reason="  "),
                    replace(approved, code="2026143")):
        with pytest.raises(ValueError):
            combine(disputed, pair, NOW + 2 * MINUTE, invalid)
    fixed, issues = combine(disputed, pair, NOW + 2 * MINUTE, approved)
    assert fixed.generation == 3 and not issues
    assert [v.blue for v in fixed.issues[0].revisions] == [5, 8]
    assert original.issues[0].result_state == "verified" and original.issues[0].active_version == 1


def test_wrong_draw_date_is_not_evidence_for_replacement():
    pair = pages("2026142", "2026143")
    original, _ = combine(None, pair, NOW)
    pair[0][1] = replace(pair[0][1], draw_date=date(2026, 12, 12))
    disputed, issues = combine(original, pair, NOW + MINUTE)
    assert issues and disputed.issues[1].result_state == "review"
    assert disputed.issues[1].revisions == original.issues[1].revisions
    with pytest.raises(ValueError):
        combine(disputed, pair, NOW + 2 * MINUTE, Approval("2026143", disputed.generation, "日期尚未确认"))


def test_cold_start_rejects_untrusted_or_unpaired_history():
    gx, sh = pages("2026142", "2026143")
    for inputs in [
        ([], sh), (gx, []), (gx + gx, sh), (gx[:1], sh[1:]), (gx, gx),
        ([replace(gx[0], source_ref="https://example.invalid")], sh),
        ([replace(gx[0], code="2028001")], sh),
        ([replace(gx[0], blue=8)], sh), pages("2026144", "2026145"),
    ]:
        with pytest.raises(ValueError):
            combine(None, inputs, NOW)


@pytest.mark.parametrize("bad_numbers", [
    {"reds": (1, 4, 9, 13, 16, 34)},
    {"reds": (1, 4, 9, 13, 16, 16)},
    {"blue": 0},
])
def test_one_malformed_result_cannot_leave_a_single_valid_candidate(bad_numbers):
    pair = pages("2026142", "2026143")
    pair[1][1] = replace(pair[1][1], **bad_numbers)
    with pytest.raises(ValueError):
        combine(None, pair, NOW)


def test_reject_clock_without_timezone_or_earlier_than_last_publication():
    pair = pages("2026143")
    with pytest.raises(ValueError):
        next_check(NOW.replace(tzinfo=None))
    with pytest.raises(ValueError):
        combine(None, pair, NOW.replace(tzinfo=None))
    current, _ = combine(None, pair, NOW)
    with pytest.raises(ValueError):
        combine(current, pair, NOW - MINUTE)


@pytest.mark.parametrize("now,failed,expected", [
    ("2026-12-15T03:59Z", False, "2026-12-15T12:00"),
    ("2026-12-15T04:00Z", False, "2026-12-15T21:20"),
    ("2026-12-15T13:20Z", False, "2026-12-15T21:45"),
    ("2026-12-15T13:45Z", False, "2026-12-15T22:30"),
    ("2026-12-15T14:30Z", False, "2026-12-16T07:00"),
    ("2026-12-15T23:00Z", False, "2026-12-16T12:00"),
    ("2026-10-01T04:00Z", False, "2026-10-02T12:00"),
    ("2026-12-15T04:00Z", True, "2026-12-15T12:30"),
    ("2026-12-15T13:20Z", True, "2026-12-15T21:45"),
    ("2026-12-15T15:55Z", True, "2026-12-16T00:25"),
])
def test_next_check_uses_beijing_slots_and_earlier_retry(now, failed, expected):
    due = next_check(datetime.fromisoformat(now), failed)
    assert due == datetime.fromisoformat(expected + "+08:00")
    assert due.tzinfo == BEIJING
