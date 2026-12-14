"""Check I02 with two independent application pools on disposable loopback PostgreSQL 16."""

import argparse
import asyncio
import json
import os
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from pathlib import Path
from threading import Barrier
from unittest.mock import patch
from uuid import uuid4

import httpx
import pytest
from alembic import command
from alembic.config import Config

from app.assistant_pg import PostgresLedger, local_pool
from app.assistant_quota import Policy, QuotaService
from app.assistant_trial import options, trial_app
from app.db_pool import make_pool
from app.models import BEIJING
from app.service import ApiError
from tests.db_access_probe import denied, permissions, seed
from tests.native_postgres import API, temporary_postgres
from tests.rehearse_batch4 import ADD_REQUEST, inventory

PREVIOUS = "0005_batch4"
REVISION = "0006_quota"


def reserve(service, subject, key):
    try:
        service.reserve(subject, key)
    except ApiError as exc:
        return exc.problem.code
    return "reserved"


def race(first, second):
    barrier = Barrier(2, timeout=5)

    def worker(operation):
        barrier.wait()
        return operation()

    with ThreadPoolExecutor(max_workers=2) as workers:
        return list(workers.map(worker, (first, second), timeout=10))


def migration(cluster, config):
    command.upgrade(config, PREVIOUS)
    seed(cluster)
    with cluster.connect() as owner:
        owner.execute(ADD_REQUEST, (os.urandom(32), uuid4()))
        saved = inventory(owner)
        command.upgrade(config, REVISION)
        assert inventory(owner) == saved
        command.downgrade(config, PREVIOUS)
        assert inventory(owner) == saved
        assert owner.execute("""
            SELECT to_regprocedure('shicai.ai_budget_used(text)'),
                   to_regprocedure('shicai.cleanup_ai_requests(timestamptz,integer)')
        """).fetchone() == (None, None)
        with local_pool(cluster.dsn("shicai_app")) as pool:
            service = QuotaService(PostgresLedger(pool))
            assert reserve(service, os.urandom(32), uuid4()) == "QUOTA_UNAVAILABLE"
        command.upgrade(config, REVISION)
        command.upgrade(config, REVISION)
        assert inventory(owner) == saved


def access(cluster, db):
    permissions(cluster, db)
    with cluster.connect(db=db) as owner:
        assert owner.execute("SELECT version_num FROM public.shicai_alembic_version").fetchone() == (REVISION,)
    for role in ("shicai_auth", "shicai_sync", "shicai_reader"):
        with cluster.connect(role, db) as conn:
            denied(conn, "SELECT shicai.ai_budget_used('trial')")
            denied(conn, "SELECT shicai.cleanup_ai_requests(now(), 1)")
    with cluster.connect("shicai_app", db) as conn:
        assert conn.execute("SELECT * FROM shicai.ai_request").fetchall() == []
        assert conn.execute("SELECT shicai.ai_budget_used('trial')").fetchone() == (2,)
        denied(conn, "DELETE FROM shicai.ai_request")
    with make_pool(cluster.dsn(db=db)) as owner_pool:
        wrong = QuotaService(PostgresLedger(owner_pool))
        assert reserve(wrong, os.urandom(32), uuid4()) == "QUOTA_UNAVAILABLE"


def concurrent(cluster, now):
    a, b, key = os.urandom(32), os.urandom(32), uuid4()
    dsn = cluster.dsn("shicai_app")
    with local_pool(dsn) as p1, local_pool(dsn) as p2:
        first, second = PostgresLedger(p1), PostgresLedger(p2)
        day = now.date().isoformat()
        # A failed transaction must release its lock, subject and reservation.
        with pytest.raises(RuntimeError, match="rollback"), first.transaction(a, day) as tx:
            tx.insert(key, 2, now, now + timedelta(days=7))
            with p2.connection() as conn:
                assert conn.execute("SELECT pg_try_advisory_xact_lock(1936222563,3)").fetchone() == (False,)
                assert conn.execute("SELECT * FROM shicai.ai_request").fetchall() == []
            raise RuntimeError("rollback")
        with p1.connection() as conn:
            assert conn.execute("SELECT nullif(current_setting('shicai.subject_mac', true),'')").fetchone() == (None,)

        def services(policy):
            return [QuotaService(ledger, policy, clock=lambda: now) for ledger in (first, second)]

        left, right = services(Policy(guest_limit=1))
        result = race(lambda: reserve(left, a, key), lambda: reserve(right, a, key))
        assert sorted(result) == ["REQUEST_PENDING", "reserved"]
        assert right.usage(a).pending == 1 and left.usage(a).remaining == 0
        assert left.usage(b).remaining == 1
        assert not left.finish(b, key, "success", 1)
        assert not left.finish(a, key, "success", 3)
        assert left.finish(a, key, "uncertain", None)
        assert not right.finish(a, key, "uncertain", None)
        assert reserve(right, a, key) == "REQUEST_UNCERTAIN"
        assert reserve(right, a, uuid4()) == "QUOTA_EXHAUSTED"
        assert right.finish(a, key, "failed", 1)
        assert reserve(left, a, key) == "REQUEST_FAILED"
        assert left.usage(a).remaining == 1
        # A paid provider failure still occupies one unit of global budget.
        with second.transaction(b, day) as tx:
            assert tx.usage() == (0, 0, 1) and tx.state(key) is None
        assert reserve(left, b, key) == "reserved"
        assert sorted(race(lambda: left.finish(b, key, "success", 1),
                           lambda: right.finish(b, key, "success", 1))) == [False, True]
        result = race(lambda: reserve(left, a, uuid4()), lambda: reserve(right, a, uuid4()))
        assert sorted(result) == ["QUOTA_EXHAUSTED", "reserved"]

        now += timedelta(days=1)
        assert reserve(right, b, key) == "REQUEST_COMPLETED"
        assert left.usage(b).remaining == 1
        left, right = services(Policy(budget_units=2))
        other = uuid4()
        result = race(lambda: reserve(left, a, other), lambda: reserve(right, b, other))
        assert sorted(result) == ["BUDGET_EXHAUSTED", "reserved"]
        winner = (a, b)[result.index("reserved")]
        assert not right.usage(a).budget_available and not left.usage(b).budget_available
        assert right.finish(winner, other, "uncertain", None)
        assert not left.usage(b).budget_available
        now += timedelta(days=1)
        assert left.usage(a).budget_available
        assert right.finish(winner, other, "success", 1)
        assert left.usage(winner).remaining == 3
        left.withhold(winner, other)
        with second.transaction(winner, (now - timedelta(days=1)).date().isoformat()) as tx:
            assert tx.state(other) == "failed" and tx.usage() == (0, 0, 1)
            assert not tx.withhold(other)
        return b, key


def cleanup(cluster, now):
    with cluster.connect() as owner, local_pool(cluster.dsn("shicai_app")) as pool:
        service = QuotaService(PostgresLedger(pool), clock=lambda: now)
        owner.execute("""
            INSERT INTO shicai.ai_request
            SELECT %s, gen_random_uuid(), 'old',
                   CASE n WHEN 1 THEN 'reserved' WHEN 2 THEN 'uncertain'
                          WHEN 3 THEN 'failed' ELSE 'success' END,
                   2, CASE WHEN n > 2 THEN 1 END, now() - interval '9 days', now() - interval '2 days'
            FROM generate_series(1, 37) n
        """, (os.urandom(32),))
        with owner.transaction():
            owner.execute("SELECT FROM shicai.ai_request WHERE window_id='old' AND state='failed' FOR UPDATE")
            assert service.cleanup() == 32
            assert service.cleanup() == 2
        assert service.cleanup() == 1
        assert owner.execute("""
            SELECT state FROM shicai.ai_request WHERE window_id='old' ORDER BY state
        """).fetchall() == [("reserved",), ("uncertain",)]
        with pool.connection() as conn:
            # Even a future cutoff cannot erase an unexpired receipt.
            assert conn.execute("SELECT shicai.cleanup_ai_requests('infinity', 999)").fetchone() == (0,)


async def restart(cluster):
    args = options(["--postgres", "--enable", "--guest-limit", "1"])
    secret, key = os.urandom(32), str(uuid4())
    request = json.loads((API / "examples/assistant.json").read_bytes())
    cookies = httpx.Cookies()
    for iteration in range(2):
        with local_pool(cluster.dsn("shicai_app")) as pool:
            app = trial_app(args, PostgresLedger(pool), secret)
            async with app.router.lifespan_context(app), httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), cookies=cookies,
                base_url="http://127.0.0.1:8011/api/v1/assistant/"
            ) as http:
                usage = (await http.get("quota")).json()
                cookies = http.cookies
                result = await http.post("suggest", headers={"Idempotency-Key": key}, json=request)
                if iteration == 0:
                    assert usage["remaining"] == 1 and result.status_code == 200
                    reset = usage["resets_at"]
                else:
                    assert result.status_code == 409 and result.json()["error"]["code"] == "REQUEST_COMPLETED"
                    if usage["resets_at"] == reset:
                        assert usage["remaining"] == 0
                        blocked = await http.post("suggest", headers={"Idempotency-Key": str(uuid4())}, json=request)
                        assert blocked.status_code == 429 and blocked.json()["error"]["code"] == "QUOTA_EXHAUSTED"


def rehearse(binaries: Path) -> dict:
    if not __debug__:
        raise RuntimeError("Run without Python optimization so that assertions remain enabled")
    config = Config(str(API / "alembic.ini"))
    for bad in ("host=other", "hostaddr=192.0.2.1", "user=shicai_owner", "service=other", "port=1,2"):
        with pytest.raises(ValueError):
            local_pool(f"host=127.0.0.1 dbname=trial user=shicai_app {bad}")
    with temporary_postgres(binaries) as cluster, patch.dict(os.environ, SHICAI_MIGRATION_DSN=cluster.dsn()):
        migration(cluster, config)
        access(cluster, "trial")
        now = datetime.now(BEIJING)
        subject, key = concurrent(cluster, now)
        cleanup(cluster, now)
        with cluster.connect() as owner:
            saved = inventory(owner)
        archive = cluster.root / "quota.dump"
        cluster.run("pg_dump", "--format=custom", "--file", archive, "--dbname=trial", owner=True)
        cluster.run("pg_restore", "--single-transaction", "--exit-on-error", "--no-owner",
                    "--dbname=restored", archive, owner=True)
        with cluster.connect(db="restored") as restored:
            assert inventory(restored) == saved
        access(cluster, "restored")
        with local_pool(cluster.dsn("shicai_app", "restored")) as pool:
            service = QuotaService(PostgresLedger(pool), clock=lambda: now)
            assert reserve(service, subject, key) == "REQUEST_COMPLETED"
            assert service.usage(subject).remaining == 2
        asyncio.run(restart(cluster))
        return dict(revision=REVISION, previous_preserved=True, two_pools=True, duplicate_rejected=True,
                    quota_and_budget=True, uncertain_reconciled=True, expired_cleaned=35, roles_verified=True,
                    http_restart=True,
                    restored_tables=len(saved), restored_rows=sum(n for n, _ in saved.values()))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-bin", required=True, type=Path)
    print(json.dumps(rehearse(parser.parse_args().pg_bin), indent=2))
