"""Rehearse U05 on an isolated loopback PostgreSQL 16 cluster."""

import argparse
import json
import os
import secrets
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from threading import Barrier
from time import monotonic, sleep
from unittest.mock import patch
from uuid import uuid4

from alembic import command
from alembic.config import Config

from app.sheet_store import SheetError, SheetStore
from app.sync_store import changes, mutate
from tests.native_postgres import API, Cluster, temporary_postgres
from tests.rehearse_sheets import CODE, REDS, REVISION, add, fails, seed

NEXT = "21"
PICK = dict(reds=REDS, blue=8)
DRAFT = dict(origin="manual", pick=PICK, locked=dict(reds=[5], blue=None),
             excluded=dict(reds=[20], blues=[2, 9]))
FAVORITE = dict(name="周末", **PICK)


def request(base, value):
    return dict(request_id=uuid4(), base_version=base, value=value)


def index(page):
    result = {(row["entity"], row["key"]): row for row in page["changes"]}
    assert len(page["changes"]) == len(result)
    return result


def analysis(endpoint):
    # The first endpoint predates the selected range and must survive saving.
    return dict(startCode="10", endCode="19", connected=True, marks=[
        dict(id=str(uuid4()), kind="line", a=dict(code="009", color="red", n=4),
             b=dict(code=endpoint, color="blue", n=12)),
        dict(id=str(uuid4()), kind="circle", a=dict(code="19", color="red", n=13)),
    ])


def race(stores, user, left, right):
    barrier = Barrier(2, timeout=5)

    def update(device, args):
        barrier.wait()
        try:
            return mutate(device, user, "draft", CODE, **args)
        except SheetError as error:
            return error.code

    with ThreadPoolExecutor(max_workers=2) as pool:
        return list(pool.map(update, stores, [left, right], timeout=10))


def drafts(owner, stores, user, other):
    first, second = stores
    assert changes(first, user) == dict(reset=True, more=False, cursor=0, changes=[])
    for cursor in (-1, False, 2**53):
        fails("INVALID_SYNC", changes, first, user, after=cursor)
    for limit in (0, True, 101):
        fails("INVALID_SYNC", changes, first, user, limit=limit)
    for issue, error in [(NEXT, "ISSUE_CLOSED"), ("22", "SCHEDULE_UNKNOWN"), ("20", "SCHEDULE_UNKNOWN")]:
        fails(error, mutate, first, user, "draft", issue, **request(0, DRAFT))
    for bad in [DRAFT | dict(locked=dict(reds=[4], blue=None)), DRAFT | dict(origin="candidate"),
                DRAFT | dict(excluded=dict(reds=[1], blues=[]))]:
        fails("INVALID_SYNC", mutate, first, user, "draft", CODE, **request(0, bad))
    # Two devices can independently generate the first save for one issue.
    partial = DRAFT | dict(pick=dict(reds=[5], blue=None))
    initial = request(0, partial)
    saved, replay = sorted(race(stores, user, initial, initial), key=lambda row: row["replayed"])
    assert saved["revision"] == 1 and replay == saved | dict(replayed=True)
    assert saved["change"]["value"] == partial
    fails("REQUEST_REUSED", mutate, first, user, "draft", CODE, **(initial | dict(value=DRAFT)))
    assert changes(second, other)["changes"] == []
    assert mutate(second, other, "draft", CODE, **(initial | dict(value=DRAFT)))["change"]["value"] == DRAFT
    assert changes(first, user)["changes"] == [saved["change"]]

    results = race(stores, user, request(1, DRAFT), request(1, DRAFT | dict(origin="mixed")))
    assert results.count("VERSION_CONFLICT") == 1
    winner = next(r for r in results if isinstance(r, dict))["change"]
    assert winner["version"] == 2
    args = add(0, 8) | dict(origin=winner["value"]["origin"], draft_version=2)
    for wrong in [dict(draft_version=1), dict(blue=3), dict(reds=[1, 2, 3, 4, 5, 6]), dict(origin="random")]:
        fails("DRAFT_CONFLICT", first.write, user, CODE, **(args | wrong))
    fails("INVALID_PICK", first.write, user, CODE, **(args | dict(draft_version=0)))
    fails("REQUEST_REUSED", first.write, user, CODE, **(args | dict(request_id=initial["request_id"])))
    owner.execute("REVOKE INSERT ON shicai.write_receipt FROM shicai_app")
    try:
        fails("SHEET_UNAVAILABLE", first.write, user, CODE, **args)
    finally:
        owner.execute("GRANT INSERT ON shicai.write_receipt TO shicai_app")
    assert changes(second, user, after=1)["changes"] == [winner]
    assert first.get(user, CODE)["version"] == 0
    confirmed = first.write(user, CODE, **args)
    assert confirmed["revision"] == 3
    page = changes(second, user, after=2, limit=1)
    assert page["cursor"] == 3 and not page["more"] and not page["reset"]
    updates = index(page)
    assert len(updates) == 2 and updates["sheet", CODE]["version"] == 1
    removed = updates["draft", CODE]
    assert removed == dict(entity="draft", key=CODE, version=3, removed=True, value=None)
    assert mutate(second, user, "draft", CODE, **initial)["change"] == removed
    fails("VERSION_CONFLICT", mutate, second, user, "draft", CODE, **request(0, partial))
    resumed = mutate(second, user, "draft", CODE, **request(3, partial))
    # The confirmation response was lost. Retrying it must not clear a new draft.
    assert first.write(user, CODE, **args) == confirmed | dict(replayed=True)
    assert changes(first, user, after=3)["changes"] == [resumed["change"]]
    fails("REQUEST_REUSED", first.write, user, CODE, **(args | dict(draft_version=None)))
    assert changes(second, other)["changes"][0]["value"] == DRAFT


def cutoff(owner, device, user):
    # Hold a draft until after the deadline to exercise the final lock in
    # confirmation. The attempted consumption and pick must both roll back.
    owner.execute("UPDATE shicai.issue SET cutoff_at=clock_timestamp()+interval '2 seconds' WHERE code=%s",
                  (CODE,))
    with ThreadPoolExecutor(max_workers=1) as workers:
        with owner.transaction():
            owner.execute("SELECT id FROM shicai.draft WHERE user_id=%s AND code=%s FOR UPDATE", (user, CODE))
            pending = workers.submit(device.write, user, CODE, **(add(0, 8) | dict(draft_version=1)))
            deadline = monotonic() + 3
            while not owner.execute("""
                SELECT EXISTS (SELECT FROM pg_locks WHERE NOT granted
                    AND pg_backend_pid() = ANY(pg_blocking_pids(pid)))
            """).fetchone()[0]:
                if monotonic() > deadline:
                    raise TimeoutError("Confirmation did not reach the draft lock")
                sleep(0.01)
            assert owner.execute("SELECT cutoff_at > clock_timestamp() FROM shicai.issue WHERE code=%s",
                                 (CODE,)).fetchone()[0]
            owner.execute("""
                SELECT pg_sleep(extract(epoch FROM cutoff_at - clock_timestamp()) + 0.05)
                FROM shicai.issue WHERE code=%s
            """, (CODE,))
        fails("ISSUE_CLOSED", pending.result, 5)
    assert changes(device, user)["changes"][0]["value"] == DRAFT
    assert device.get(user, CODE)["picks"] == []
    owner.execute("UPDATE shicai.issue SET selection_from=clock_timestamp() WHERE code=%s", (NEXT,))
    # Exclusion-only scratch rows have an empty integer array and nullable blue.
    empty = dict(reds=[], blue=None)
    rules = DRAFT | dict(pick=empty, locked=empty)
    assert mutate(device, user, "draft", NEXT, **request(0, rules))["change"]["value"] == rules


def rollover(owner, stores, user, other):
    first, second = stores
    original = first.get(user, CODE)["picks"]
    key = str(uuid4())
    favorite = request(0, FAVORITE)
    f = mutate(first, user, "favorite", key, **favorite)
    initial = analysis(CODE)
    a = mutate(first, user, "analysis", CODE, **request(0, initial))
    assert a["change"]["value"]["updatedAt"] > 0
    for bad in [analysis(NEXT), analysis("999"), initial | dict(startCode="19", endCode="10"),
                initial | dict(endCode=CODE), initial | dict(marks=initial["marks"] * 2)]:
        fails("INVALID_SYNC", mutate, first, user, "analysis", CODE, **request(a["revision"], bad))
    fails("ISSUE_CLOSED", mutate, first, user, "analysis", NEXT, **request(0, analysis(NEXT)))
    assert changes(second, other)["cursor"] == 1
    cutoff(owner, second, other)
    fails("ISSUE_CLOSED", mutate, first, user, "draft", CODE, **request(4, DRAFT))
    # An offline edit to a historical analysis is distinct from a pick.
    revised = initial | dict(connected=False)
    mutate(second, user, "analysis", CODE, **request(a["revision"], revised))
    fails("VERSION_CONFLICT", mutate, first, user, "analysis", CODE, **request(a["revision"], None))
    fails("INVALID_SYNC", mutate, first, user, "analysis", NEXT, **request(0, initial))
    later = analysis(NEXT)
    b = mutate(first, user, "analysis", NEXT, **request(0, later))
    owner.execute("UPDATE shicai.analysis SET updated_at=updated_at-interval '180 days' WHERE user_id=%s",
                  (user,))
    rows = index(changes(second, user))
    for code, expected in [(CODE, revised), (NEXT, later)]:
        actual = rows["analysis", code]["value"]
        assert actual["connected"] == expected["connected"]
        assert actual["marks"] == sorted(expected["marks"], key=lambda mark: mark["id"])
    assert rows["analysis", NEXT]["value"]["updatedAt"] < b["change"]["value"]["updatedAt"]
    copy = rows["favorite", key]["value"]
    edited = DRAFT | dict(pick=dict(reds=copy["reds"], blue=16), origin="ai")
    next_draft = mutate(second, user, "draft", NEXT, **request(0, edited))
    assert index(changes(first, user))["draft", NEXT]["value"] == edited
    assert first.get(user, NEXT)["picks"] == []
    second.write(user, NEXT, **(add(0, 16) | dict(draft_version=next_draft["revision"], origin="ai")))
    assert first.get(user, NEXT)["picks"][0]["blue"] == 16
    assert first.get(user, NEXT)["picks"][0]["origin"] == "ai"
    assert first.get(user, CODE)["picks"] == original
    assert index(changes(first, user))["favorite", key] == f["change"]
    deleted = mutate(second, user, "favorite", key, **request(f["revision"], None))
    assert deleted["change"]["removed"]
    assert mutate(first, user, "favorite", key, **favorite)["change"] == deleted["change"]
    for stale in (0, f["revision"]):
        fails("VERSION_CONFLICT", mutate, first, user, "favorite", key, **request(stale, FAVORITE))
    mutate(first, user, "analysis", NEXT, **request(b["revision"], None))
    remaining = index(changes(second, user))
    assert remaining["analysis", NEXT]["removed"] and not remaining["analysis", CODE]["removed"]
    assert len(remaining["analysis", CODE]["value"]["marks"]) == 2
    return key


def pagination(owner, store, user, key):
    full = changes(store, user)
    cursor, collected = 0, {}
    while True:
        page = changes(store, user, after=cursor, limit=1)
        assert not page["reset"] and page["cursor"] == cursor + 1
        cursor = page["cursor"]
        collected.update(index(page))
        if not page["more"]:
            break
    assert cursor == full["cursor"] and collected == index(full)
    assert changes(store, user, after=cursor)["changes"] == []
    # A full refresh must include live rows even if old pointers were pruned.
    with owner.transaction():
        owner.execute("UPDATE shicai.app_user SET sync_floor=sync_version WHERE id=%s", (user,))
        owner.execute("""
            DELETE FROM shicai.change_log c WHERE user_id=%s AND (NOT removed OR EXISTS (
                SELECT FROM shicai.change_log newer WHERE newer.user_id=c.user_id AND newer.entity=c.entity
                    AND newer.entity_key=c.entity_key AND newer.revision>c.revision))
        """, (user,))
    for after in (0, cursor - 1, cursor + 1):
        reset = changes(store, user, after=after, limit=1)
        assert reset["reset"] and not reset["more"] and reset["cursor"] == cursor
        assert index(reset) == collected
    assert not changes(store, user, after=cursor)["reset"]
    fails("VERSION_CONFLICT", mutate, store, user, "favorite", key, **request(0, FAVORITE))
    restored = mutate(store, user, "favorite", key,
                      **request(collected["favorite", key]["version"], FAVORITE))
    assert restored["change"]["value"] == FAVORITE
    assert changes(store, user, after=cursor)["changes"] == [restored["change"]]


def exercise(cluster: Cluster):
    command.upgrade(Config(str(API / "alembic.ini")), REVISION)
    secret, user, other = secrets.token_bytes(32), uuid4(), uuid4()
    dsn = cluster.dsn("shicai_app")
    with cluster.connect() as owner, closing(SheetStore(dsn, secret)) as a, closing(SheetStore(dsn, secret)) as b:
        seed(owner, user, other)
        owner.execute("UPDATE shicai.app_user SET sync_version=0 WHERE id=%s", (user,))
        for code, sort in [("009", 9), ("10", 10), ("19", 19)]:
            owner.execute("""
                INSERT INTO shicai.issue(code, sort_key, draw_date, sealed_at)
                VALUES (%s, %s, current_date - %s, now()-interval '1 day')
            """, (code, sort, 20 - sort))
        drafts(owner, (a, b), user, other)
        key = rollover(owner, (a, b), user, other)
        pagination(owner, b, user, key)


def rehearse(binaries: Path):
    if not __debug__:
        raise RuntimeError("Run without Python optimization so that assertions remain enabled")
    with temporary_postgres(binaries) as cluster:
        with patch.dict(os.environ, SHICAI_MIGRATION_DSN=cluster.dsn()):
            exercise(cluster)
    return dict(revision=REVISION, isolation=True, stale_write_rejected=True, rollback=True,
                atomic_confirmation=True, retry=True, cutoff=True, favorite_copy=True, analysis_history=True,
                delete_sync=True, whole_revision_pages=True, cursor_reset=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-bin", required=True, type=Path)
    print(json.dumps(rehearse(parser.parse_args().pg_bin), indent=2))
