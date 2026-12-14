from dataclasses import replace
from datetime import timedelta, timezone

import pytest

from app.models import Snapshot
from app.source import Feed, sample_feed, snapshot_feed
from tests.draw_parity import compare_feeds, scenarios


def test_all_scenarios_match_file_reads_with_equivalent_utc_timestamps(tmp_path):
    path = tmp_path / "snapshot.json"
    totals = {}
    for name, snapshot, now, target in scenarios():
        path.write_text(snapshot.model_dump_json(), encoding="utf8")
        file = replace(snapshot_feed(path), now=lambda: now)
        data = snapshot.model_dump()
        for row in data["issues"]:
            for entry in [row, *row["revisions"]]:
                for key in ("selection_from", "cutoff_at", "checked_at"):
                    if entry.get(key):
                        entry[key] = entry[key].astimezone(timezone.utc)
        utc = Feed("snapshot", lambda: Snapshot.model_validate(data), lambda: now.astimezone(timezone.utc))
        hits = {"published": (3, True), "corrected": (3, False)}.get(name)
        totals[name] = compare_feeds(file, utc, target=target, expected_hits=hits)
    assert set(totals) == {"before", "waiting", "published", "corrected", "review", "year", "gap"}
    for name, result in totals.items():
        assert result == {"http_pairs": 9, "hit_checks": int(name in ("published", "corrected"))}


@pytest.mark.parametrize("outside_window", [False, True])
def test_live_and_replay_windows_are_independent_in_long_archives(outside_window):
    sample = sample_feed("published")
    data = sample.read().model_dump()
    rows = data["issues"]
    first = rows[0]
    rows[:0] = [
        dict(first, code="001", sort_key=-2, draw_date=first["draw_date"] - timedelta(days=6),
             result_state="review"),
        dict(first, code="002", sort_key=-1, draw_date=first["draw_date"] - timedelta(days=3),
             previous_code="001"),
    ]
    first["previous_code"] = "002"
    # The oldest review remains in pending_issues even when it is outside both windows.
    if outside_window:
        for row in rows[2:-1]:
            row["result_state"] = "review"
    feed = Feed("snapshot", lambda: Snapshot.model_validate(data), sample.now)
    target = "002" if outside_window else "2026142"
    assert compare_feeds(feed, feed, target=target) == {"http_pairs": 9, "hit_checks": 0}


def test_a12_hit_expectation_is_opt_in_even_for_the_same_code_and_version():
    sample = sample_feed("published")
    data = sample.read().model_dump()
    data["issues"][-2]["revisions"][0]["blue"] = 16
    feed = Feed("snapshot", lambda: Snapshot.model_validate(data), sample.now)
    assert compare_feeds(feed, feed, target="2026142")["hit_checks"] == 0
    with pytest.raises(AssertionError, match="A12 hit count"):
        compare_feeds(feed, feed, target="2026142", expected_hits=(3, True))


@pytest.mark.parametrize("change", ["source", "ball", "cutoff"])
def test_parity_rejects_public_drift(change):
    original = sample_feed("published")
    data = original.read().model_dump()
    if change == "ball":
        draw = data["issues"][0]["revisions"][0]
        draw["blue"] = draw["blue"] % 16 + 1
    elif change == "cutoff":
        data["issues"][-1]["cutoff_at"] += timedelta(microseconds=1)
    altered = Feed("snapshot" if change == "source" else "sample",
                   lambda: Snapshot.model_validate(data), original.now)
    with pytest.raises(AssertionError, match="HTTP response pair"):
        compare_feeds(original, altered, target="2026142")
