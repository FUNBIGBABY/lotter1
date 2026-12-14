"""Rehearse U06 preview decisions and atomic imports on loopback PostgreSQL 16."""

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
from uuid import UUID, uuid4

from alembic import command
from alembic.config import Config

from app.guest_import import ImportInput, apply
from app.sheet_store import SheetStore
from app.sync_store import changes, mutate
from tests.native_postgres import API, Cluster, temporary_postgres
from tests.rehearse_sheets import CODE, REDS, REVISION, add, fails, seed
from tests.rehearse_sync import DRAFT, FAVORITE, analysis, index, request


def batch(base, **overrides):
    data = dict(source_id=str(uuid4()), request_id=uuid4(), base_version=base,
                picks=[], drafts=[], favorites=[], analyses=[])
    return ImportInput.model_validate(data | overrides)


def pick(blue=8, code=CODE):
    return dict(id=str(uuid4()), issue=code, reds=REDS, blue=blue, origin="mixed")


def draft(mode, value=DRAFT):
    return dict(id=str(uuid4()), issue=CODE, mode=mode, value=value)


def favorite(name="周末"):
    return dict(id=str(uuid4()), value=FAVORITE | dict(name=name))


def confirm(owner, devices, user, other):
    a, b = devices
    local = batch(0, drafts=[draft("primary")])
    original = DRAFT | dict(pick=dict(reds=[5], blue=None))
    mutate(a, user, "draft", CODE, **request(0, original))
    fails("VERSION_CONFLICT", apply, b, user, local)
    fails("VERSION_CONFLICT", apply, b, user, batch(1, drafts=[draft("primary")]))
    fails("VERSION_CONFLICT", apply, b, other, batch(0, drafts=[draft("replace")]))
    fails("ISSUE_CLOSED", apply, a, user, batch(1, picks=[pick(code="19")]))
    fails("SCHEDULE_UNKNOWN", apply, a, user, batch(1, picks=[pick(code="22")]))
    a.write(user, CODE, **add(0, 16))
    before = changes(a, user)
    body = batch(2, picks=[pick(16), pick(), pick(1)], drafts=[draft("copy")],
                 favorites=[favorite(), favorite("同号不同名")], analyses=[dict(issue=CODE, value=analysis(CODE))])
    owner.execute("REVOKE INSERT ON shicai.import_receipt FROM shicai_app")
    try:
        fails("SHEET_UNAVAILABLE", apply, a, user, body)
    finally:
        owner.execute("GRANT INSERT ON shicai.import_receipt TO shicai_app")
    assert index(changes(b, user)) == index(before)
    assert len(b.get(user, CODE)["picks"]) == 1

    barrier = Barrier(2, timeout=5)

    def submit(device):
        barrier.wait()
        return apply(device, user, body)

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(submit, devices, timeout=10))
    assert dict(revision=3, imported=6, skipped=1) in results
    assert dict(revision=3, imported=0, skipped=7) in results
    assert [p["blue"] for p in b.get(user, CODE)["picks"]] == [16, 8, 1]
    assert owner.execute("SELECT count(*) FROM shicai.pick WHERE imported").fetchone() == (2,)
    assert owner.execute("SELECT count(*) FROM shicai.import_receipt").fetchone() == (8,)
    delta = changes(b, user, after=2, limit=1)
    assert not delta["more"] and delta["cursor"] == 3 and len(delta["changes"]) == 5
    copy, = [row for row in delta["changes"] if row["entity"] == "draft"]
    assert copy["key"].startswith(CODE + ":") and UUID(copy["key"].split(":")[1]).version == 4
    assert copy["value"] == DRAFT
    full = index(changes(b, user))
    assert full["draft", CODE]["value"] == original and len(full) == 6
    assert len(full["analysis", CODE]["value"]["marks"]) == 2
    assert index(changes(b, user, after=2)) == index(delta)
    assert changes(b, user, after=3)["changes"] == []
    assert not changes(b, other)["changes"]
    fails("REQUEST_REUSED", apply, b, user, batch(3, request_id=body.request_id, picks=[pick()]))
    fails("VERSION_CONFLICT", apply, a, user, batch(3, analyses=[dict(issue=CODE, value=analysis(CODE))]))
    return body, copy


def reimport(owner, devices, user, other, body, copy):
    a, b = devices
    changed = body.model_dump()
    changed["picks"][0]["blue"] = 11
    fails("IMPORT_CONFLICT", apply, a, user,
          ImportInput.model_validate(changed | dict(base_version=3, request_id=uuid4())))
    # Same data from other sources must not duplicate a copy, pick or group.
    repeats = batch(3, picks=[pick()], favorites=[favorite()], drafts=[draft("copy")])
    assert apply(b, user, repeats) == dict(revision=3, imported=0, skipped=3)
    fails("REQUEST_REUSED", apply, a, user, batch(3, request_id=repeats.request_id, picks=[pick(9)]))
    assert apply(a, user, batch(3, drafts=[draft("replace", DRAFT | dict(origin="random"))]))["imported"] == 1
    assert apply(a, user, repeats) == dict(revision=3, imported=0, skipped=3)
    delta = changes(b, user, after=3)["changes"]
    assert len(delta) == 1 and delta[0]["key"] == CODE and delta[0]["value"]["origin"] == "random"
    assert index(changes(b, user))["draft", copy["key"]] == copy
    mutate(a, user, "draft", CODE, **request(4, None))
    sheet = b.get(user, CODE)
    b.write(user, CODE, action="remove", request_id=uuid4(), base_version=sheet["version"],
            pick_id=sheet["picks"][1]["id"])
    mutate(a, user, "analysis", CODE, **request(3, None))
    retry = batch(7, **{k: v for k, v in body.model_dump().items() if k not in ("base_version", "request_id")})
    assert apply(a, user, retry) == dict(revision=7, imported=0, skipped=7)
    assert apply(b, user, body) == dict(revision=3, imported=0, skipped=7)
    assert changes(b, user, after=7)["changes"] == []
    assert [p["blue"] for p in b.get(user, CODE)["picks"]] == [16, 1]
    full = index(changes(a, user))
    assert full["draft", CODE]["removed"] and full["analysis", CODE]["removed"]
    assert full["draft", copy["key"]] == copy
    # The same browser, local IDs and request ID belong to a separate namespace here.
    other_body = batch(0, request_id=body.request_id, source_id=body.source_id,
                       drafts=[body.drafts[0].model_dump() | dict(mode="primary")])
    assert apply(a, other, other_body) == dict(revision=1, imported=1, skipped=0)
    assert changes(b, other)["changes"][0]["value"] == DRAFT
    owner.execute("UPDATE shicai.app_user SET sync_floor=sync_version WHERE id=%s", (user,))
    owner.execute("DELETE FROM shicai.change_log WHERE user_id=%s AND NOT removed", (user,))
    reset = changes(a, user, after=6)
    assert reset["reset"] and index(reset) == full


def cutoff(owner, device, user):
    body = batch(1, drafts=[draft("copy", DRAFT | dict(origin="random"))],
                 picks=[pick()], favorites=[favorite()])
    owner.execute("UPDATE shicai.issue SET cutoff_at=clock_timestamp()+interval '2 seconds' WHERE code=%s",
                  (CODE,))
    with ThreadPoolExecutor(max_workers=1) as pool:
        with owner.transaction():
            owner.execute("SELECT id FROM shicai.draft WHERE user_id=%s FOR UPDATE", (user,))
            waiting = pool.submit(apply, device, user, body)
            deadline = monotonic() + 3
            while not owner.execute("""
                SELECT EXISTS (SELECT FROM pg_locks WHERE NOT granted
                    AND pg_backend_pid() = ANY(pg_blocking_pids(pid)))
            """).fetchone()[0]:
                if monotonic() > deadline:
                    raise TimeoutError("Import did not reach the draft lock")
                sleep(0.01)
            assert owner.execute("SELECT cutoff_at > clock_timestamp() FROM shicai.issue WHERE code=%s",
                                 (CODE,)).fetchone()[0]
            owner.execute("""
                SELECT pg_sleep(extract(epoch FROM cutoff_at - clock_timestamp()) + 0.05)
                FROM shicai.issue WHERE code=%s
            """, (CODE,))
        fails("ISSUE_CLOSED", waiting.result, 5)
    fails("ISSUE_CLOSED", apply, device, user, batch(1, drafts=[draft("copy", DRAFT | dict(origin="random"))]))
    assert not device.get(user, CODE)["picks"] and not changes(device, user, after=1)["changes"]
    assert owner.execute("SELECT count(*) FROM shicai.import_receipt WHERE user_id=%s", (user,)).fetchone() == (1,)
    assert apply(device, user, batch(1, favorites=[favorite()]))["imported"] == 1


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
        body, copy = confirm(owner, (a, b), user, other)
        reimport(owner, (a, b), user, other, body, copy)
        cutoff(owner, b, other)


def rehearse(binaries: Path):
    if not __debug__:
        raise RuntimeError("Run without Python optimization so that assertions remain enabled")
    with temporary_postgres(binaries) as cluster:
        with patch.dict(os.environ, SHICAI_MIGRATION_DSN=cluster.dsn()):
            exercise(cluster)
    return dict(revision=REVISION, isolation=True, stale_preview_rejected=True, rollback=True,
                concurrent_import=True, copy_and_replace=True, duplicate_skipped=True,
                delete_preserved=True, cursor_reset=True, cutoff=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-bin", required=True, type=Path)
    print(json.dumps(rehearse(parser.parse_args().pg_bin), indent=2))
