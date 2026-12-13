"""Read one local data source per application. No upstream I/O."""

import json
import os
from dataclasses import dataclass
from datetime import datetime, time, timedelta
from pathlib import Path
from typing import Callable

from .models import BEIJING, Snapshot, Source

FIXTURES = Path(__file__).resolve().parents[2] / "fixtures"


@dataclass(frozen=True)
class Feed:
    source: Source
    read: Callable[[], Snapshot]
    now: Callable[[], datetime]


def snapshot_feed(path: Path) -> Feed:
    return Feed("snapshot", lambda: Snapshot.model_validate_json(path.read_bytes()),
                lambda: datetime.now(BEIJING))


def store_feed(directory: Path) -> Feed:
    from .publication import read_current

    def read() -> Snapshot:
        snapshot = read_current(directory)
        if snapshot is None:
            raise FileNotFoundError("尚无已发布快照")
        return snapshot

    return Feed("snapshot", read, lambda: datetime.now(BEIJING))


def sample_feed(phase: str = "published") -> Feed:
    # Only fixtures use a synthetic timetable. Never derive live cutoffs from these times.
    sample = json.loads((FIXTURES / "preview.json").read_text(encoding="utf8"))
    scenarios = json.loads((FIXTURES / "scenarios.json").read_text(encoding="utf8"))
    events = {k: datetime.fromisoformat(v) for k, v in scenarios["events"].items()}
    cutoff = events["cutoff"]
    publication = events["delayedPublication"]
    correction = events["correction"]
    generation, now = {
        "before": (1, cutoff - timedelta(milliseconds=1)),
        "waiting": (1, cutoff),
        "published": (2, publication),
        "corrected": (3, correction),
    }[phase]
    rows = sample["history"]
    records = []
    for idx, draw in enumerate([*rows, sample["next"]]):
        item = dict(code=draw["code"], sort_key=idx, draw_date=draw["date"],
                    previous_code=draw["previousCode"], selection_from=None, cutoff_at=None,
                    schedule_state="pending", result_state="pending")
        date = datetime.fromisoformat(draw["date"]).date()
        if idx >= len(rows) - 1:
            start, end = ((cutoff - timedelta(days=2), cutoff) if idx < len(rows)
                          else (cutoff, datetime.combine(date, cutoff.timetz())))
            item.update(schedule_state="verified", schedule_source="fixture",
                        schedule_checked_at=cutoff - timedelta(days=2),
                        selection_from=start, cutoff_at=end)
        if idx < len(rows) - 1 or (idx == len(rows) - 1 and now >= publication):
            checked = (publication if idx == len(rows) - 1 else
                       datetime.combine(date, time(22), BEIJING))
            revisions = [dict(version=1, reds=draw["reds"], blue=draw["blue"],
                              checked_at=checked, source_ref="fixture:preview")]
            if idx == len(rows) - 1 and now >= correction:
                revisions.append(dict(version=2, **scenarios["correction"], checked_at=correction,
                                      source_ref="fixture:correction"))
            item.update(result_state="verified", sealed_at=checked, revisions=revisions,
                        active_version=len(revisions))
        records.append(item)
    data = dict(schema_version=1, generation=generation, issues=records,
                published_at=min(now, cutoff - timedelta(milliseconds=1)) if generation == 1 else now)
    snapshot = Snapshot.model_validate_json(json.dumps(data, default=datetime.isoformat))
    return Feed("sample", lambda: snapshot, lambda: now)


def configured_feed() -> Feed:
    path = os.environ.get("SHICAI_SNAPSHOT")
    store = os.environ.get("SHICAI_STORE")
    phase = os.environ.get("SHICAI_SAMPLE_PHASE")
    if store is not None:
        if not store or path is not None or phase is not None:
            raise ValueError("请单独指定发布目录")
        return store_feed(Path(store))
    if path is None:
        return sample_feed(phase or "published")
    if not path or phase is not None:
        raise ValueError("请单独指定快照路径或样本阶段")
    return snapshot_feed(Path(path))
