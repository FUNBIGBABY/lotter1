"""Rehearse U06–U07 guest imports and replay on loopback PostgreSQL 16."""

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
from tests.rehearse_sheets import CODE, REDS, add, fails, seed
from tests.rehearse_sync import DRAFT, FAVORITE, analysis, index, request

REVISION = "0004_imports"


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


def expect(result, body, revision, statuses, *, replayed=False):
    keys = [(kind, item.id) for kind, group in (("pick", body.picks), ("draft", body.drafts),
                                               ("favorite", body.favorites)) for item in group]
    keys.extend(("mark", mark.id) for a in body.analyses for mark in a.value.marks)
    items = [dict(kind=kind, local_id=local_id, status=status)
             for (kind, local_id), status in zip(keys, statuses, strict=True)]
    count = statuses.count("imported")
    assert result == dict(operation_id=body.request_id, revision=revision, replayed=replayed,
                          items=items, imported=count, skipped=len(items) - count), result


def check(device, user, body, revision, statuses, *, replayed=False):
    expect(apply(device, user, body), body, revision, statuses, replayed=replayed)


def confirm(owner, devices, user, other):
    a, b = devices
    local = batch(0, drafts=[draft("primary")])
    original = DRAFT | dict(pick=dict(reds=[5], blue=None))
    mutate(a, user, "draft", CODE, **request(0, original))
    fails("VERSION_CONFLICT", apply, b, user, local)
    check(b, user, batch(1, drafts=[draft("primary")]), 1, ["conflict"])
    rejected = batch(0, drafts=[draft("replace")])
    check(b, other, rejected, 0, ["conflict"])
    check(a, other, rejected, 0, ["conflict"], replayed=True)
    check(a, user, batch(1, picks=[pick(code="19")]), 1, ["closed"])
    check(a, user, batch(1, picks=[pick(code="22")]), 1, ["unknown_issue"])
    a.write(user, CODE, **add(0, 16))
    before = changes(a, user)
    body = batch(2, picks=[pick(16), pick() | dict(origin="ai"), pick(1)], drafts=[draft("copy")],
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
    saved, replay = sorted(results, key=lambda item: item["replayed"])
    expect(saved, body, 3, ["duplicate"] + ["imported"] * 7)
    assert replay == saved | {"replayed": True}
    assert [p["blue"] for p in b.get(user, CODE)["picks"]] == [16, 8, 1]
    assert [p["origin"] for p in b.get(user, CODE)["picks"]] == ["manual", "ai", "mixed"]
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
    check(a, user, batch(3, analyses=[dict(issue=CODE, value=analysis(CODE))]), 3, ["conflict"] * 2)
    return body, copy


def reimport(owner, devices, user, other, body, copy):
    a, b = devices
    changed = body.model_dump()
    changed["picks"][0]["blue"] = 11
    altered = ImportInput.model_validate(changed | dict(base_version=3, request_id=uuid4()))
    check(a, user, altered, 3, ["conflict"] + ["duplicate"] * 7)
    # Same data from other sources must not duplicate a copy, pick or group.
    repeats = batch(3, picks=[pick()], favorites=[favorite()], drafts=[draft("copy")])
    check(b, user, repeats, 3, ["duplicate"] * 3)
    fails("REQUEST_REUSED", apply, a, user, batch(3, request_id=repeats.request_id, picks=[pick(9)]))
    assert apply(a, user, batch(3, drafts=[draft("replace", DRAFT | dict(origin="ai"))]))["imported"] == 1
    check(a, user, repeats, 3, ["duplicate"] * 3, replayed=True)
    delta = changes(b, user, after=3)["changes"]
    assert len(delta) == 1 and delta[0]["key"] == CODE and delta[0]["value"]["origin"] == "ai"
    assert index(changes(b, user))["draft", copy["key"]] == copy
    mutate(a, user, "draft", CODE, **request(4, None))
    sheet = b.get(user, CODE)
    b.write(user, CODE, action="remove", request_id=uuid4(), base_version=sheet["version"],
            pick_id=sheet["picks"][1]["id"])
    mutate(a, user, "analysis", CODE, **request(3, None))
    retry = batch(7, **{k: v for k, v in body.model_dump().items() if k not in ("base_version", "request_id")})
    check(a, user, retry, 7, ["duplicate"] * 8)
    check(b, user, body, 3, ["duplicate"] + ["imported"] * 7, replayed=True)
    assert changes(b, user, after=7)["changes"] == []
    assert [p["blue"] for p in b.get(user, CODE)["picks"]] == [16, 1]
    full = index(changes(a, user))
    assert full["draft", CODE]["removed"] and full["analysis", CODE]["removed"]
    assert full["draft", copy["key"]] == copy
    # The same browser, local IDs and request ID belong to a separate namespace here.
    other_body = batch(0, request_id=body.request_id, source_id=body.source_id,
                       drafts=[body.drafts[0].model_dump() | dict(mode="primary")])
    check(a, other, other_body, 1, ["imported"])
    assert changes(b, other)["changes"][0]["value"] == DRAFT
    owner.execute("UPDATE shicai.app_user SET sync_floor=sync_version WHERE id=%s", (user,))
    owner.execute("DELETE FROM shicai.change_log WHERE user_id=%s AND NOT removed", (user,))
    reset = changes(a, user, after=6)
    assert reset["reset"] and index(reset) == full


def mixed(owner, devices, user, body):
    a, b = devices
    valid = analysis("19") | dict(startCode="009", endCode="10")
    # Legal ball values, but one endpoint points beyond the target. Even
    # the other valid mark in this drawing must stay out of the account.
    bad = analysis("21")
    current = batch(7, source_id=body.source_id,
                    picks=[pick(12), body.picks[0].model_dump() | dict(blue=11)],
                    drafts=[draft("replace")], favorites=[favorite("手选留档"), body.favorites[0]],
                    analyses=[dict(issue="19", value=valid), dict(issue=CODE, value=bad),
                              dict(issue="999", value=analysis("999")), dict(issue="21", value=analysis("21"))])
    statuses = (["imported", "conflict", "conflict", "imported", "duplicate"]
                + ["imported"] * 2 + ["invalid"] * 2 + ["unknown_issue"] * 2 + ["closed"] * 2)
    # Simulate a failure after preparing both the successful rows and
    # their source keys. Retrying the request must still be a first attempt.
    owner.execute("REVOKE INSERT ON shicai.write_receipt FROM shicai_app")
    try:
        fails("SHEET_UNAVAILABLE", apply, a, user, current)
    finally:
        owner.execute("GRANT INSERT ON shicai.write_receipt TO shicai_app")
    assert not changes(b, user, after=7)["changes"]
    check(a, user, current, 8, statuses)
    check(b, user, current, 8, statuses, replayed=True)
    assert [p["blue"] for p in b.get(user, CODE)["picks"]] == [16, 1, 12]
    delta = index(changes(b, user, after=7))
    assert len(delta) == 3 and len(delta["analysis", "19"]["value"]["marks"]) == 2
    assert index(changes(b, user))["analysis", CODE]["removed"]
    assert owner.execute("""
        SELECT entity, import_statuses FROM shicai.write_receipt WHERE user_id=%s AND request_id=%s
    """, (user, current.request_id)).fetchone() == ("import", statuses)
    assert owner.execute("""
        SELECT count(*) FROM shicai.import_receipt WHERE user_id=%s AND source_id=%s
    """, (user, UUID(body.source_id))).fetchone() == (12,)
    # A fresh request only reconsiders unresolved rows. The source ID of a
    # conflicted draft has not been consumed. The same draft can now be saved.
    resolved = batch(8, source_id=body.source_id, picks=[current.picks[0]],
                     drafts=[current.drafts[0].model_dump() | dict(mode="primary")],
                     analyses=[current.analyses[0]])
    check(b, user, resolved, 9, ["duplicate", "imported", "duplicate", "duplicate"])
    check(a, user, current, 8, statuses, replayed=True)
    edited = body.analyses[0].value.model_dump()
    edited["marks"][1]["id"] = str(uuid4())
    check(a, user, batch(9, source_id=body.source_id, analyses=[dict(issue=CODE, value=edited)]),
          9, ["duplicate", "conflict"])
    assert index(changes(b, user))["analysis", CODE]["removed"]

    # U06 stored only a request MAC and revision, never an outcome vector.
    legacy = batch(0, favorites=[favorite("旧版回执")])
    mac = a.payload_mac(b"import", [str(user), legacy.model_dump(mode="json")])
    owner.execute("""
        INSERT INTO shicai.write_receipt(user_id, request_id, payload_mac, entity, entity_key, revision, accepted_at)
        VALUES (%s, %s, %s, 'favorite', %s, 1, clock_timestamp())
    """, (user, legacy.request_id, mac, str(uuid4())))
    fails("IMPORT_RECEIPT_UNAVAILABLE", apply, a, user, legacy)
    assert changes(b, user, after=9)["changes"] == []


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
        expect(waiting.result(5), body, 2, ["closed", "closed", "imported"])
    check(device, user, body, 2, ["closed", "closed", "imported"], replayed=True)
    check(device, user, batch(2, drafts=[draft("copy", DRAFT | dict(origin="random"))]), 2, ["closed"])
    assert not device.get(user, CODE)["picks"]
    delta = changes(device, user, after=1)["changes"]
    assert len(delta) == 1 and delta[0]["entity"] == "favorite"
    assert owner.execute("SELECT count(*) FROM shicai.import_receipt WHERE user_id=%s", (user,)).fetchone() == (2,)
    check(device, user, batch(2, favorites=[favorite()]), 2, ["duplicate"])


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
        mixed(owner, (a, b), user, body)
        cutoff(owner, b, other)


def rehearse(binaries: Path):
    if not __debug__:
        raise RuntimeError("Run without Python optimization so that assertions remain enabled")
    with temporary_postgres(binaries) as cluster:
        with patch.dict(os.environ, SHICAI_MIGRATION_DSN=cluster.dsn()):
            exercise(cluster)
    return dict(revision=REVISION, isolation=True, stale_preview_rejected=True, rollback=True,
                concurrent_import=True, copy_and_replace=True, duplicate_skipped=True,
                delete_preserved=True, cursor_reset=True, cutoff=True, mixed_results=True,
                exact_replay=True, legacy_receipt_checked=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-bin", required=True, type=Path)
    print(json.dumps(rehearse(parser.parse_args().pg_bin), indent=2))
