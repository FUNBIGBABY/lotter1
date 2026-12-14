"""Rehearse A22, A28 and A29 on disposable loopback PostgreSQL 16."""

import argparse
import json
import os
import secrets
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from threading import Barrier
from unittest.mock import patch
from uuid import uuid4

from alembic import command
from alembic.config import Config

from app.guest_import import apply
from app.sheet_store import SheetError, SheetStore
from app.sync_store import changes, mutate
from tests.db_access_probe import denied
from tests.native_postgres import API, Cluster, temporary_postgres
from tests.rehearse_imports import REVISION, batch, check, draft, favorite, pick
from tests.rehearse_sheets import add, fails
from tests.rehearse_sync import index, request

CODE, NEXT = "2026142", "2026143"
ENDPOINT = dict(code="2026139", color="red", n=8)


def drawing(target):
    # Both analyses circle the same ball. The second even points at issue 142.
    return dict(startCode="2026139", endCode="2026141", connected=True, marks=[
        dict(id=str(uuid4()), kind="circle", a=ENDPOINT),
        dict(id=str(uuid4()), kind="line", a=ENDPOINT,
             b=dict(code=CODE, color="blue", n=8 if target == CODE else 11)),
    ])


def deletion(include, sheet=2, analysis=2):
    return dict(request_id=uuid4(), base_version=sheet, delete_analysis=include, analysis_version=analysis)


def prepare(owner, users):
    owner.execute("""
        INSERT INTO shicai.issue(code, sort_key, draw_date, sealed_at)
        SELECT (2026000+n)::text, n, current_date + (n-142), now()-interval '1 day'
        FROM generate_series(139,141) n;
        INSERT INTO shicai.issue(code, sort_key, draw_date, selection_from, cutoff_at,
                                 schedule_state, schedule_source, schedule_checked_at)
        VALUES ('2026142', 142, current_date, now()-interval '1 hour', now()+interval '1 hour',
                'verified', 'fixture', now());
    """)
    # Batch 3 has no chat tables. Use an owner-only fixture with the same
    # account and issue references, independent of sheets and analyses.
    owner.execute("""
        CREATE SCHEMA chat_fixture;
        CREATE TABLE chat_fixture.conversation (
            user_id uuid REFERENCES shicai.app_user(id), id uuid, PRIMARY KEY(user_id, id)
        );
        CREATE TABLE chat_fixture.message (
            user_id uuid, conversation_id uuid, code text REFERENCES shicai.issue(code), body text,
            FOREIGN KEY (user_id, conversation_id) REFERENCES chat_fixture.conversation(user_id, id)
        )
    """)
    for i, user in enumerate(users):
        owner.execute("INSERT INTO shicai.app_user(id,email_key) VALUES (%s,%s)",
                      (user, f"trial{i}@example.invalid"))
    owner.execute("""
        INSERT INTO chat_fixture.conversation SELECT id, gen_random_uuid() FROM shicai.app_user;
        INSERT INTO chat_fixture.message SELECT user_id, id, '2026142', '模拟对话'
            FROM chat_fixture.conversation
    """)


def rollover(owner):
    owner.execute("""
        UPDATE shicai.issue SET cutoff_at=clock_timestamp() WHERE code='2026142';
        INSERT INTO shicai.issue(code, sort_key, draw_date, selection_from, cutoff_at,
                                 schedule_state, schedule_source, schedule_checked_at)
        SELECT '2026143', 143, current_date+1, cutoff_at, now()+interval '1 hour',
               'verified', 'fixture', now() FROM shicai.issue WHERE code='2026142'
    """)


def race(left, right):
    barrier = Barrier(2, timeout=5)

    def run(fn):
        barrier.wait()
        try:
            return fn()
        except SheetError as error:
            return error.code

    with ThreadPoolExecutor(max_workers=2) as workers:
        return list(workers.map(run, (left, right), timeout=10))


def delete(owner, devices, user, include):
    a, b = devices
    # A preview may be cancelled. Reading the history, sheet and analysis
    # must not issue a write receipt or change the sync cursor.
    before = changes(a, user)
    sheet = b.get(user, CODE)
    history = b.history(user)
    assert sheet["closed"] and len(sheet["picks"]) == 3
    assert history["items"] == [dict(code=CODE, count=3, draw_date=sheet["draw_date"])]
    assert index(changes(b, user))["analysis", CODE]["version"] == 2
    assert changes(a, user, after=before["cursor"])["changes"] == []
    assert owner.execute("SELECT count(*) FROM shicai.write_receipt WHERE user_id=%s", (user,)).fetchone() == (4,)

    # The second device changes the chart after the preview. Default deletion
    # must keep this newer drawing. Opting in requires seeing its new version.
    update = request(2, drawing(CODE) | dict(connected=False))
    assert mutate(b, user, "analysis", CODE, **update)["revision"] == 5
    fails("VERSION_CONFLICT", a.delete_history, user, CODE, **deletion(False, sheet=1))
    fails("VERSION_CONFLICT", a.delete_history, user, CODE, **deletion(True))
    args = deletion(include, analysis=5 if include else 2)
    old = index(changes(b, user))
    owner.execute("REVOKE INSERT ON shicai.write_receipt FROM shicai_app")
    try:
        fails("SHEET_UNAVAILABLE", a.delete_history, user, CODE, **args)
    finally:
        owner.execute("GRANT INSERT ON shicai.write_receipt TO shicai_app")
    assert b.get(user, CODE) == sheet and b.history(user) == history
    assert index(changes(b, user)) == old and changes(b, user)["cursor"] == 5

    results = race(lambda: a.delete_history(user, CODE, **args), lambda: b.delete_history(user, CODE, **args))
    receipt = dict(operation_id=args["request_id"], code=CODE, revision=6, replayed=False, delete_analysis=include)
    assert receipt in results and receipt | dict(replayed=True) in results
    assert owner.execute("""
        SELECT entity, entity_key, revision, octet_length(payload_mac), import_statuses
        FROM shicai.write_receipt WHERE user_id=%s AND request_id=%s
    """, (user, args["request_id"])).fetchone() == ("sheet", CODE, 6, 32, None)
    fails("REQUEST_REUSED", b.delete_history, user, CODE, **(args | dict(delete_analysis=not include)))
    fails("HISTORY_NOT_FOUND", b.delete_history, user, CODE, **deletion(include, sheet=3, analysis=6))
    assert owner.execute("""
        SELECT version, history_deleted_at IS NOT NULL,
               (SELECT count(*) FROM shicai.pick p WHERE p.user_id=s.user_id AND p.code=s.code),
               (SELECT count(*) FROM shicai.mark m WHERE m.user_id=s.user_id AND m.target=s.code)
        FROM shicai.sheet s WHERE user_id=%s AND code=%s
    """, (user, CODE)).fetchone() == (3, True, 0, 0 if include else 2)

    delta = changes(b, user, after=5, limit=1)
    assert delta["cursor"] == 6 and not delta["more"] and not delta["reset"]
    removed = {("sheet", CODE): dict(entity="sheet", key=CODE, removed=True, value=None, version=3)}
    if include:
        removed["analysis", CODE] = dict(entity="analysis", key=CODE, removed=True,
                                         value=None, version=6, history_deleted=True)
    assert index(delta) == removed
    expected = old | removed
    # An older page points at the previous edit. It must still resolve to the
    # current chart state, never to numbers or marks that have been erased.
    earlier = changes(b, user, after=4, limit=1)
    assert earlier["more"] and earlier["cursor"] == 5
    assert index(earlier) == {("analysis", CODE): expected["analysis", CODE]}
    # Preserve the other chart, the favorite and the draft, including IDs.
    assert index(changes(a, user)) == expected
    assert any(m["a"] == ENDPOINT and m["kind"] == "circle"
               for m in expected["analysis", NEXT]["value"]["marks"])
    assert mutate(b, user, "analysis", CODE, **update)["change"] == expected["analysis", CODE]
    return sheet, expected


def reconnect(owner, devices, user, sheet, expected, original, imported):
    a, b = devices
    empty = sheet | dict(picks=[], version=3)
    for device in devices:
        assert device.get(user, CODE) == empty and not device.history(user)["items"]
        assert changes(device, user, after=6)["changes"] == []
    # A stale tab retries a successful add, then tries to add, edit or remove.
    replay = b.write(user, CODE, **original)
    assert replay["replayed"] and replay["sheet"] == empty
    pick_id = sheet["picks"][0]["id"]
    for operation in [add(2, 7), add(3, 7), add(2, 7) | dict(action="edit", pick_id=pick_id),
                      dict(action="remove", request_id=uuid4(), base_version=2, pick_id=pick_id)]:
        fails("ISSUE_CLOSED", b.write, user, CODE, **operation)
    for version in (0, 2):
        fails("VERSION_CONFLICT", mutate, b, user, "analysis", CODE, **request(version, drawing(CODE)))

    # Discard outdated change pointers before a second, full refresh.
    owner.execute("UPDATE shicai.app_user SET sync_floor=sync_version WHERE id=%s", (user,))
    owner.execute("DELETE FROM shicai.change_log WHERE user_id=%s AND NOT removed", (user,))
    reset = changes(b, user, after=4)
    assert reset["reset"] and reset["cursor"] == 6 and index(reset) == expected
    if expected["analysis", CODE]["removed"]:
        fails("ANALYSIS_DELETED", mutate, b, user, "analysis", CODE, **request(6, drawing(CODE)))

    # U07 receipts describe the historical result, never a fresh insertion.
    check(b, user, imported, 2, ["imported"] * 6, replayed=True)
    retry = imported.model_copy(update={"request_id": uuid4()})
    fails("VERSION_CONFLICT", apply, b, user, retry)
    check(b, user, retry.model_copy(update={"base_version": 6}), 6, ["duplicate"] * 6)
    fresh = batch(6, picks=[pick(10, CODE)], analyses=[dict(issue=CODE, value=drawing(CODE))])
    check(b, user, fresh, 6, ["closed", "conflict", "conflict"])
    assert a.get(user, CODE) == empty and index(changes(a, user)) == expected
    assert changes(b, user, after=6)["changes"] == []


def separate_erasures(devices, user):
    # Independently clearing a retained drawing creates a second removal at
    # another revision. This must not permanently lock the analysis slot.
    a, b = devices
    clear = mutate(a, user, "analysis", CODE, **request(5, None))
    assert clear["revision"] == 7 and clear["change"]["removed"] and "history_deleted" not in clear["change"]
    assert index(changes(b, user, after=6)) == {("analysis", CODE): clear["change"]}
    drawing_again = mutate(b, user, "analysis", CODE, **request(7, drawing(CODE)))
    assert drawing_again["revision"] == 8 and not drawing_again["change"]["removed"]
    assert index(changes(a, user))["sheet", CODE]["removed"]


def concurrent_analysis(devices, user):
    # No initial analysis. A stale device tries to create it while the other
    # deletes history and opts to remove any marks. Both must not succeed.
    a, b = devices
    remove = deletion(True, sheet=1, analysis=0)
    delete_result, write_result = race(
        lambda: a.delete_history(user, CODE, **remove),
        lambda: mutate(b, user, "analysis", CODE, **request(0, drawing(CODE))),
    )
    if delete_result == "VERSION_CONFLICT":
        assert write_result["revision"] == 2
        assert a.get(user, CODE)["picks"]
        a.delete_history(user, CODE, **deletion(True, sheet=1, analysis=2))
    else:
        assert delete_result["revision"] == 2 and write_result == "VERSION_CONFLICT"
    rows = index(changes(b, user))
    assert rows["analysis", CODE]["removed"] and rows["sheet", CODE]["removed"]
    assert rows["analysis", CODE]["history_deleted"]
    assert not b.get(user, CODE)["picks"]


def exercise(cluster: Cluster):
    command.upgrade(Config(str(API / "alembic.ini")), REVISION)
    dsn, secret = cluster.dsn("shicai_app"), secrets.token_bytes(32)
    with cluster.connect() as owner, closing(SheetStore(dsn, secret)) as a, closing(SheetStore(dsn, secret)) as b:
        keep, remove, other, concurrent = users = [uuid4() for _ in range(4)]
        prepare(owner, users)
        with cluster.connect("shicai_app") as app:
            denied(app, "SELECT * FROM chat_fixture.message")
        messages = "SELECT * FROM chat_fixture.message ORDER BY user_id"
        chat = owner.execute(messages).fetchall()
        original = add(0, 6)
        imported = batch(1, picks=[pick(8, CODE), pick(9, CODE)], drafts=[draft("primary") | dict(issue=CODE)],
                         favorites=[favorite()], analyses=[dict(issue=CODE, value=drawing(CODE))])
        # Reuse request IDs and source IDs across accounts to verify isolation.
        for user in users:
            a.write(user, CODE, **original)
            if user != concurrent:
                check(a, user, imported, 2, ["imported"] * 6)
        fails("ISSUE_OPEN", a.delete_history, keep, CODE, **deletion(True))
        fails("SCHEDULE_UNKNOWN", a.delete_history, keep, "999", **deletion(False))
        rollover(owner)
        for bad in [dict(base_version=0), dict(delete_analysis=1), dict(analysis_version=False),
                    dict(analysis_version=-1), dict(request_id="invalid")]:
            fails("INVALID_HISTORY", a.delete_history, keep, CODE, **(deletion(True) | bad))
        for user in (keep, remove, other):
            a.write(user, NEXT, **add(0, 2))
            mutate(a, user, "analysis", NEXT, **request(0, drawing(NEXT)))
        untouched = index(changes(b, other)), b.get(other, CODE)
        for user, include in [(keep, False), (remove, True)]:
            if include:
                owner.execute("UPDATE shicai.issue SET sealed_at=now() WHERE code=%s", (CODE,))
            current = b.get(user, NEXT)
            sheet, expected = delete(owner, (a, b), user, include)
            reconnect(owner, (a, b), user, sheet, expected, original, imported)
            assert a.get(user, NEXT) == current
        separate_erasures((a, b), keep)
        concurrent_analysis((a, b), concurrent)
        assert (index(changes(a, other)), a.get(other, CODE)) == untouched
        assert owner.execute(messages).fetchall() == chat and len(chat) == len(users)


def rehearse(binaries: Path):
    if not __debug__:
        raise RuntimeError("Run without Python optimization so that assertions remain enabled")
    with temporary_postgres(binaries) as cluster, patch.dict(os.environ, SHICAI_MIGRATION_DSN=cluster.dsn()):
        exercise(cluster)
    return dict(revision=REVISION, default_keeps_analysis=True, separate_erasures=True,
                target_only=True, chat_fixture=True,
                account_isolation=True, stale_device=True, stale_cursor=True, retry_import=True,
                concurrent_delete=True, concurrent_analysis=True, rollback=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-bin", required=True, type=Path)
    print(json.dumps(rehearse(parser.parse_args().pg_bin), indent=2))
