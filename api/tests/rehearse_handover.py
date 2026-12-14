"""Exercise both stores on a disposable loopback PostgreSQL cluster. No existing DB is used."""

import argparse
import json
import os
from dataclasses import replace
from datetime import timedelta
from pathlib import Path
from unittest.mock import patch

import pytest
from alembic import command
from alembic.config import Config

from app.db_draws import read_snapshot, write_snapshot
from app.draw_store import transaction
from app.handover import audit, handover
from app.ingest import Approval, Calendar
from app.models import Snapshot
from app.publication import BusyError, exclusive, publish, read_current, replace_pointer
from app.source import Feed, sample_feed, store_feed
from app.sync import pause_result, synchronize
from tests.draw_parity import compare_feeds, scenarios
from tests.native_postgres import API, Cluster, temporary_postgres

REVISION = "0002_handover"


def migrate(cluster: Cluster):
    config = Config(str(API / "alembic.ini"))
    for db in ("trial", "reference", "restored"):
        with patch.dict(os.environ, SHICAI_MIGRATION_DSN=cluster.dsn(db=db)):
            command.upgrade(config, REVISION)
            if db == "trial":
                command.downgrade(config, "0001_batch3")
                command.upgrade(config, REVISION)


def fixtures(cluster: Cluster) -> dict:
    cases = {}
    with cluster.connect("shicai_sync", "reference") as conn:
        for name, snapshot, now, target in scenarios():
            with conn.transaction(force_rollback=True):
                assert write_snapshot(conn, snapshot)
                assert not write_snapshot(conn, snapshot)
                left = Feed("snapshot", lambda: snapshot, lambda: now)
                right = replace(left, read=lambda: read_snapshot(conn))
                audit(snapshot, right.read())
                hits = {"published": (3, True), "corrected": (3, False)}.get(name)
                cases[name] = compare_feeds(left, right, target=target, expected_hits=hits)
            assert read_snapshot(conn) is None
    return cases


def copy_to(store: Path, snapshot: Snapshot):
    with exclusive(store):
        publish(store, snapshot)


def interrupted(store: Path, feed: Feed, generation: int):
    def fail_after_switch(directory, pointer):
        replace_pointer(directory, pointer)
        raise OSError("simulated interruption")

    def switch(action):
        return handover(store, action, expected_generation=generation)

    # A pointer change followed by a failed commit must not enable either writer.
    with patch("app.handover.replace_pointer", fail_after_switch), pytest.raises(OSError):
        switch("activate")
    with pytest.raises(ValueError):
        feed.read()
    with pytest.raises(ValueError):
        read_current(store)
    with pytest.raises(ValueError):
        switch("rollback")
    assert switch("recover")["status"] == "recovered"
    assert switch("activate")["status"] == "activated"
    assert feed.read().generation == generation
    with pytest.raises(ValueError):
        switch("recover")
    # Conversely, a lost rename after releasing the DB writer is also recoverable.
    with patch("app.handover.replace_pointer", side_effect=OSError), pytest.raises(OSError):
        switch("rollback")
    with pytest.raises(ValueError):
        feed.read()
    assert switch("recover")["status"] == "recovered"


def exercise_writes(store: Path, feed: Feed, initial: Snapshot, target: str):
    generation = initial.generation
    now = initial.published_at + timedelta(days=1)
    args = (store, target, generation, "fixture:hold")
    assert pause_result(*args, check=True, clock=lambda: now)["status"] == "would_publish"
    assert feed.read() == initial
    # A transaction already reading the old revision must not mix it with new rows.
    with transaction() as reader:
        assert read_snapshot(reader) == initial
        assert pause_result(*args, clock=lambda: now)["generation"] == generation + 1
        assert read_snapshot(reader) == initial
    held = feed.read()
    record = next(row for row in held.issues if row.code == target)
    assert record.result_state == "review"
    with pytest.raises(ValueError):
        handover(store, "rollback", expected_generation=generation)
    latest = record.revisions[-1]
    now += timedelta(seconds=2)
    batch = dict(schema_version=1, observed_at=now.isoformat(), results=[
        dict(code=target, draw_date=record.draw_date.isoformat(), source_ref="fixture:correction",
             reds=latest.reds, blue=latest.blue % 16 + 1)])
    path = store.parent / "synthetic.json"
    path.write_text(json.dumps(batch), encoding="utf8")
    approval = Approval(target, generation + 1, "fixture:checked")
    # This synthetic input tests the handover independently of year-specific holidays.
    calendar = Calendar(extra=(record.draw_date,))
    result = synchronize(path, store, approval=approval, clock=lambda: now, calendar=calendar)
    assert result["generation"] == generation + 2
    assert synchronize(path, store, clock=lambda: now, calendar=calendar)["status"] == "unchanged"
    updated = feed.read()
    after = next(row for row in updated.issues if row.code == target)
    assert after.active_version == record.active_version + 1 and after.result_state == "verified"
    assert after.revisions[:-1] == record.revisions and after.revisions[-1].blue != latest.blue
    assert updated.generation == generation + 2
    assert len(list(store.glob("snapshot-*.json"))) == 1
    with pytest.raises(ValueError):
        handover(store, "rollback", expected_generation=generation)
    assert feed.read() == updated


def exercise(cluster: Cluster, snapshot: Snapshot) -> dict:
    store = cluster.root / "work"
    copy_to(store, snapshot)
    generation = snapshot.generation
    target = next(row.code for row in reversed(snapshot.issues) if row.result_state == "verified")
    feed = replace(store_feed(store), now=lambda: snapshot.published_at)
    baseline = replace(feed, read=lambda: read_current(cluster.root / "copy"))
    copy_to(cluster.root / "copy", snapshot)

    def switch(action):
        return handover(store, action, expected_generation=generation)

    try:
        assert feed.read() == snapshot
        with exclusive(store), pytest.raises(BusyError):
            switch("stage")
        with transaction(sync=True), pytest.raises(BusyError):
            switch("stage")
        report = switch("stage")
        assert report["status"] == "staged"
        assert switch("stage")["status"] == "unchanged"
        assert switch("verify")["numbers_sha256"] == report["numbers_sha256"]
        with pytest.raises(ValueError):
            handover(store, "activate", expected_generation=generation + 1)
        for role in ("shicai_owner", "shicai_app"):
            with patch.dict(os.environ, SHICAI_READER_DSN=cluster.dsn(role)), pytest.raises(ValueError):
                switch("activate")
        # A second database holding identical contents still has a different identity.
        with patch.dict(os.environ, SHICAI_SYNC_DSN=cluster.dsn("shicai_sync", "restored")):
            assert switch("stage")["status"] == "staged"
            with pytest.raises(ValueError):
                switch("activate")
            # Simulate a true restore including the original stream identity.
            with cluster.connect() as source, cluster.connect(db="restored") as copy:
                stream = source.execute("SELECT stream_id FROM shicai.publication").fetchone()
                copy.execute("UPDATE shicai.publication SET stream_id = %s", stream)
            with pytest.raises(ValueError, match="同库"):
                switch("activate")
        assert feed.read() == snapshot
        interrupted(store, feed, generation)
        assert switch("activate")["status"] == "activated"
        with patch("app.db_draws.read_snapshot", wraps=read_snapshot) as reads:
            first = feed.read()
            assert first == snapshot
            first.issues.clear()  # Request-local objects cannot alter the cached payload.
            report.update(compare_feeds(baseline, feed, target=target))
            assert reads.call_count == 1
            report["full_db_reads"] = reads.call_count
        with pytest.raises(ValueError):
            handover(cluster.root / "copy", "stage")
        with patch.dict(os.environ, SHICAI_READER_DSN=cluster.dsn("shicai_reader", "restored")):
            other = store_feed(store)
            try:
                with pytest.raises(ValueError):
                    other.read()
            finally:
                other.close()
        with patch.dict(os.environ, SHICAI_SYNC_DSN=cluster.dsn("shicai_sync", "restored")):
            with pytest.raises(ValueError):
                switch("rollback")
            with pytest.raises(ValueError):
                switch("recover")
            with cluster.connect() as source, cluster.connect(db="restored") as copy:
                token = source.execute("SELECT writer_id FROM shicai.publication").fetchone()
                copy.execute("UPDATE shicai.publication SET writer_id = %s", token)
            with pytest.raises(ValueError, match="同库"):
                switch("rollback")
        assert switch("rollback")["status"] == "rolled_back"
        assert feed.read() == read_current(store) == snapshot
        assert switch("activate")["status"] == "activated"
        exercise_writes(store, feed, snapshot, target)
        assert baseline.read() == snapshot
        with patch.dict(os.environ, SHICAI_MIGRATION_DSN=cluster.dsn()):
            with pytest.raises(RuntimeError, match="existing publication identity"):
                command.downgrade(Config(str(API / "alembic.ini")), "0001_batch3")
        assert feed.read().generation == generation + 2
    finally:
        feed.close()
    return report


def catch_up(cluster: Cluster):
    store = cluster.root / "catch-up"
    before, published, corrected = [sample_feed(phase).read() for phase in ("before", "published", "corrected")]
    copy_to(store, before)
    assert handover(store, "stage")["status"] == "staged"
    copy_to(store, published)
    copy_to(store, corrected)
    with pytest.raises(ValueError):
        handover(store, "activate", expected_generation=corrected.generation)
    with transaction(sync=True) as writer, pytest.raises(ValueError):
        write_snapshot(writer, corrected)
    assert read_current(store) == corrected
    assert handover(store, "stage")["status"] == "staged"
    assert handover(store, "verify")["generation"] == 3
    # Reject removal or changes to prior results. An error after a partial
    # insert must roll the entire batch back, including the release marker.
    broken = corrected.model_copy(deep=True, update={"generation": 4})
    for row, ref in zip(broken.issues[-3:-1], ("fixture:new", "   "), strict=True):
        row.active_version += 1
        row.revisions.append(row.revisions[-1].model_copy(update={
            "version": row.active_version, "source_ref": ref, "blue": row.revisions[-1].blue % 16 + 1,
        }))
    with pytest.raises(ValueError, match="事务失败"):
        with transaction(sync=True) as writer:
            write_snapshot(writer, broken)
    damaged = corrected.model_copy(deep=True, update={"generation": 4})
    damaged.issues[-2].revisions[0].source_ref = "fixture:rewritten"
    copy_to(store, damaged)
    with pytest.raises(ValueError):
        handover(store, "stage")
    with transaction() as reader:
        assert read_snapshot(reader) == corrected


def rehearse(binaries: Path, store: Path | None) -> dict:
    if not __debug__:
        raise RuntimeError("Run without Python optimization so that assertions remain enabled")
    snapshot = read_current(store) if store else sample_feed().read()
    if not snapshot or not any(row.result_state == "verified" for row in snapshot.issues):
        raise ValueError("需要一份有已核实历史的完整快照")
    with temporary_postgres(binaries) as cluster:
        migrate(cluster)
        cases = fixtures(cluster)
        for db in ("reference", "trial"):
            with patch.dict(os.environ, SHICAI_SYNC_DSN=cluster.dsn("shicai_sync", db),
                            SHICAI_READER_DSN=cluster.dsn("shicai_reader", db)):
                if db == "reference":
                    catch_up(cluster)
                else:
                    report = exercise(cluster, snapshot)
        if store:
            assert read_current(store) == snapshot
        return dict(revision=REVISION, baseline=report, scenarios=cases, catch_up=True, single_writer=True,
                    nonempty_downgrade_refused=True, separate_copy_refused=True,
                    interrupted_handover_recovered=True, rollback_after_write_refused=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-bin", required=True, type=Path)
    parser.add_argument("--store", type=Path, help="Read an existing file snapshot, exercise a temporary copy")
    args = parser.parse_args()
    print(json.dumps(rehearse(args.pg_bin, args.store), indent=2))
