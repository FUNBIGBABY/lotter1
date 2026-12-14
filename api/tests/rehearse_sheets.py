"""Run U04 account-sheet checks against disposable, loopback-only PostgreSQL 16."""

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

import pytest
from alembic import command
from alembic.config import Config

from app.sheet_store import SheetError, SheetStore
from tests.native_postgres import API, Cluster, temporary_postgres

REVISION = "0003_auth"
CODE = "00020"
REDS = [1, 5, 9, 17, 23, 33]


def fails(code, fn, *args, **kwargs):
    with pytest.raises(SheetError) as error:
        fn(*args, **kwargs)
    assert error.value.code == code, (code, error.value.code)


def add(version, blue):
    return dict(action="add", request_id=uuid4(), base_version=version, reds=REDS, blue=blue, origin="manual")


def seed(owner, user, other):
    # The account revision may already include changes to other entities.
    owner.execute("""
        INSERT INTO shicai.app_user(id, email_key, sync_version)
        VALUES (%s, 'user@example.invalid', 9), (%s, 'other@example.invalid', 0)
    """, (user, other))
    owner.execute("""
        INSERT INTO shicai.issue(code, sort_key, draw_date, selection_from, cutoff_at,
                                 schedule_state, schedule_source, schedule_checked_at)
        VALUES (%s, 20, current_date, now()-interval '1 hour', now()+interval '1 hour',
                'verified', 'fixture', now()),
               ('21', 21, current_date+1, now()+interval '2 hours', now()+interval '3 hours',
                'verified', 'fixture', now()),
               ('22', 22, current_date+2, NULL, NULL, 'pending', NULL, NULL)
    """, (CODE,))


def race(store, user, first, second):
    barrier = Barrier(2, timeout=5)

    def submit(args):
        barrier.wait()
        try:
            return store.write(user, CODE, **args)
        except SheetError as exc:
            return exc.code

    with ThreadPoolExecutor(max_workers=2) as pool:
        return list(pool.map(submit, [first, second], timeout=10))


def writes(owner, store, user, other):
    assert store.get(user, CODE)["version"] == 0
    fails("SCHEDULE_UNKNOWN", store.get, user, "20")
    fails("SCHEDULE_UNKNOWN", store.write, user, "22", **add(0, 2))
    fails("ISSUE_CLOSED", store.write, user, "21", **add(0, 2))
    for invalid in (dict(reds=[1, 2, 2, 4, 5, 6]), dict(reds=REDS[::-1]), dict(blue=True),
                    dict(blue=17), dict(origin="local"), dict(origin="candidate"), dict(pick_id=uuid4())):
        fails("INVALID_PICK", store.write, user, CODE, **(add(0, 1) | invalid))
    # Force an error after the pick, account revision and change log were written.
    owner.execute("REVOKE INSERT ON shicai.write_receipt FROM shicai_app")
    fails("SHEET_UNAVAILABLE", store.write, user, CODE, **add(0, 1))
    owner.execute("GRANT INSERT ON shicai.write_receipt TO shicai_app")
    assert store.get(user, CODE)["version"] == 0
    assert owner.execute("SELECT count(*) FROM shicai.change_log").fetchone() == (0,)

    first = add(0, 1) | dict(origin="ai")
    original, retry = sorted(race(store, user, first, first), key=lambda row: row["replayed"])
    assert not original["replayed"] and retry == original | dict(replayed=True)
    assert original["revision"] == 10 and len(original["sheet"]["picks"]) == 1
    assert original["sheet"]["picks"][0]["origin"] == "ai"
    fails("REQUEST_REUSED", store.write, user, CODE, **(first | dict(blue=9)))
    fails("REQUEST_REUSED", store.write, user, "21", **first)
    fails("VERSION_CONFLICT", store.write, user, CODE, **add(0, 2))
    fails("DUPLICATE_PICK", store.write, user, CODE, **add(1, 1))

    # An identical request ID is independent in a different account. The first
    # account's picks cannot be edited or removed by the second one.
    assert store.get(other, CODE)["picks"] == []
    second = first | dict(blue=13)
    entry = store.write(other, CODE, **second)
    foreign = original["sheet"]["picks"][0]["id"]
    fails("PICK_NOT_FOUND", store.write, other, CODE, action="remove", pick_id=foreign,
          base_version=1, request_id=uuid4())
    edit = add(1, 14) | dict(action="edit", pick_id=entry["sheet"]["picks"][0]["id"])
    results = race(store, other, edit, edit | dict(request_id=uuid4(), blue=15))
    assert results.count("VERSION_CONFLICT") == 1
    removed = store.write(other, CODE, action="remove", pick_id=edit["pick_id"],
                          base_version=2, request_id=uuid4())
    assert removed["sheet"]["picks"] == [] and removed["sheet"]["version"] == 3
    assert store.write(other, CODE, **second)["sheet"] == removed["sheet"]
    assert store.get(user, CODE) == original["sheet"]

    for blue in range(2, 6):
        store.write(user, CODE, **add(blue - 1, blue))
    saved = store.get(user, CODE)
    assert [p["blue"] for p in saved["picks"]] == [1, 2, 3, 4, 5]
    change = add(5, 16) | dict(action="edit", pick_id=foreign, origin="mixed")
    fails("DUPLICATE_PICK", store.write, user, CODE, **(change | dict(blue=4)))
    store.write(user, CODE, **change)  # Drop the response, as if the device disconnected.
    saved["picks"][0].update(blue=16, origin="mixed")
    saved["version"] = 6
    assert store.get(user, CODE) == saved
    assert store.history(user) == dict(items=[], next_before=None)
    return original, first, change, saved


def crossing_cutoff(owner, store, user, change):
    # Block at the last row lock. A timestamp sampled at transaction, issue-lock
    # or pick-statement start would incorrectly admit this edit.
    owner.execute("UPDATE shicai.issue SET cutoff_at=clock_timestamp()+interval '2 seconds' WHERE code=%s",
                  (CODE,))
    with ThreadPoolExecutor(max_workers=1) as workers:
        with owner.transaction():
            owner.execute("SELECT id FROM shicai.pick WHERE user_id=%s AND id=%s FOR UPDATE",
                          (user, change["pick_id"]))
            late = change | dict(request_id=uuid4(), base_version=6, blue=11)
            waiting = workers.submit(store.write, user, CODE, **late)
            deadline = monotonic() + 3
            while not owner.execute("""
                SELECT EXISTS (SELECT FROM pg_locks
                    WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid)))
            """).fetchone()[0]:
                if monotonic() > deadline:
                    raise TimeoutError("Edit did not queue on the pick lock")
                sleep(0.01)
            assert owner.execute("SELECT cutoff_at > clock_timestamp() FROM shicai.issue WHERE code=%s",
                                 (CODE,)).fetchone() == (True,)
            owner.execute("""
                SELECT pg_sleep(extract(epoch FROM cutoff_at - clock_timestamp()) + 0.05)
                FROM shicai.issue WHERE code=%s
            """, (CODE,))
        fails("ISSUE_CLOSED", waiting.result, 5)


def archive(owner, store, user, other, original, first, change, saved):
    saved["closed"] = True
    assert store.get(user, CODE) == saved
    assert store.history(user) == dict(items=[dict(code=CODE, draw_date=saved["draw_date"], count=5)],
                                       next_before=None)
    assert store.history(other)["items"] == []
    assert owner.execute("SELECT count(*) FROM shicai.draft").fetchone() == (0,)
    assert store.write(user, CODE, **first) == original | dict(sheet=saved, replayed=True)
    replay = store.write(user, CODE, **change)
    assert replay["replayed"] and replay["sheet"] == saved and replay["revision"] == 15
    fails("ISSUE_CLOSED", store.write, user, CODE, **add(6, 8))
    fails("ISSUE_CLOSED", store.write, user, CODE, action="remove", base_version=6,
          request_id=uuid4(), pick_id=change["pick_id"])
    assert owner.execute("""
        SELECT p.accepted_at, p.accepted_at < i.cutoff_at
        FROM shicai.pick p JOIN shicai.issue i ON i.code=p.code
        WHERE p.id=%s
    """, (change["pick_id"],)).fetchone() == (replay["accepted_at"], True)
    assert owner.execute("""
        SELECT c.revision FROM shicai.change_log c JOIN shicai.write_receipt r
        USING (user_id, entity, entity_key, revision)
        WHERE c.user_id=%s AND c.entity='sheet' AND c.entity_key=%s AND NOT c.removed
          AND octet_length(r.payload_mac)=32 ORDER BY c.revision
    """, (user, CODE)).fetchall() == [(v,) for v in range(10, 16)]
    assert owner.execute("SELECT sync_version FROM shicai.app_user WHERE id=%s", (user,)).fetchone() == (15,)

    # Historical codes deliberately sort differently as strings.
    for key, code in [(8, "8"), (9, "009"), (10, "10")]:
        owner.execute("""
            INSERT INTO shicai.issue(code, sort_key, draw_date, sealed_at)
            VALUES (%s, %s, current_date - %s, now()-interval '1 day')
        """, (code, key, 20 - key))
        owner.execute("INSERT INTO shicai.sheet(user_id, code) VALUES (%s, %s)", (user, code))
        owner.execute("""
            INSERT INTO shicai.pick(user_id, code, id, position, reds, blue, origin, accepted_at)
            VALUES (%s, %s, %s, 1, %s, 1, 'manual', now()-interval '2 days')
        """, (user, code, uuid4(), REDS))
    page = store.history(user, limit=2)
    assert [i["code"] for i in page["items"]] == [CODE, "10"] and page["next_before"] == "10"
    page = store.history(user, before=page["next_before"], limit=2)
    assert [i["code"] for i in page["items"]] == ["009", "8"] and page["next_before"] is None
    fails("SCHEDULE_UNKNOWN", store.history, user, before="999")
    assert store.get(user, "10")["closed"]
    fails("ISSUE_CLOSED", store.write, user, "10", **add(1, 8))

    # Simulate the tombstone that U08 will leave. Neither old requests nor new
    # submissions can reconstruct any numbers from an acceptance receipt.
    with owner.transaction():
        owner.execute("DELETE FROM shicai.pick WHERE user_id=%s AND code=%s", (user, CODE))
        owner.execute("""
            UPDATE shicai.sheet SET version=version+1, history_deleted_at=clock_timestamp()
            WHERE user_id=%s AND code=%s
        """, (user, CODE))
    fails("ISSUE_CLOSED", store.write, user, CODE, **add(7, 8))
    after = store.write(user, CODE, **change)
    assert after == replay | dict(sheet=saved | dict(picks=[], version=7))
    assert [i["code"] for i in store.history(user)["items"]] == ["10", "009", "8"]


def exercise(cluster: Cluster):
    command.upgrade(Config(str(API / "alembic.ini")), REVISION)
    secret = secrets.token_bytes(32)
    user, other = uuid4(), uuid4()
    with closing(SheetStore(cluster.dsn(), secret)) as wrong:
        fails("SHEET_UNAVAILABLE", wrong.get, user, CODE)
    dsn = cluster.dsn("shicai_app")
    with cluster.connect() as owner:
        seed(owner, user, other)
        with closing(SheetStore(dsn, secret)) as store:
            original, first, change, saved = writes(owner, store, user, other)
            crossing_cutoff(owner, store, user, change)
        with closing(SheetStore(dsn, secret)) as device:
            archive(owner, device, user, other, original, first, change, saved)


def rehearse(binaries: Path) -> dict:
    if not __debug__:
        raise RuntimeError("Run without Python optimization so that assertions remain enabled")
    with temporary_postgres(binaries) as cluster:
        with patch.dict(os.environ, SHICAI_MIGRATION_DSN=cluster.dsn()):
            exercise(cluster)
    return dict(revision=REVISION, role_separation=True, account_isolation=True, rollback=True,
                concurrent_retry=True, version_conflict=True, duplicate_rejected=True,
                closed_while_waiting=True, lost_response=True, final_picks=5, paginated_history=True,
                no_draft_upload=True, deleted_not_restored=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-bin", required=True, type=Path)
    print(json.dumps(rehearse(parser.parse_args().pg_bin), indent=2))
