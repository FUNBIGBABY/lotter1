"""Check I07-A daily ledger snapshots on disposable loopback PostgreSQL 16."""

import argparse
import json
import os
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import pytest
from alembic import command
from alembic.config import Config

from app.assistant_pg import PostgresLedger, local_pool
from app.assistant_quota import DailyTotals, QuotaService
from app.models import BEIJING
from app.service import ApiError
from tests.db_access_probe import denied
from tests.native_postgres import API, temporary_postgres
from tests.rehearse_batch4 import inventory

PREVIOUS = "0006_quota"
REVISION = "0007_reports"
REPORT = "SELECT * FROM shicai.ai_daily_totals(%s)"


def access(cluster, day):
    params = (day.isoformat(),)
    for role in ("shicai_auth", "shicai_sync", "shicai_reader"):
        with cluster.connect(role) as conn:
            denied(conn, REPORT, params)
    with cluster.connect("shicai_app") as conn:
        result = conn.execute(REPORT, params)
        assert [col.name for col in result.description] == [
            "success", "failed", "reserved", "uncertain", "charged_units", "held_units"
        ]
        assert result.fetchall() == [(1, 1, 1, 1, 3, 4)]
        assert conn.execute("SELECT shicai.ai_budget_used(%s)", params).fetchone() == (7,)
        assert conn.execute("SELECT * FROM shicai.ai_request").fetchall() == []
        denied(conn, "DELETE FROM shicai.ai_request")


def migrate(cluster, config, service, day):
    with cluster.connect() as owner:
        saved = inventory(owner)
        command.upgrade(config, "head")
        assert owner.execute("SELECT version_num FROM public.shicai_alembic_version").fetchone() == (REVISION,)
        assert owner.execute("""
            SELECT prosecdef, provolatile, proconfig FROM pg_proc
            WHERE oid = 'shicai.ai_daily_totals(text)'::regprocedure
        """).fetchone() == (True, "s", ["search_path=pg_catalog, pg_temp"])
        access(cluster, day)
        command.downgrade(config, PREVIOUS)
        assert inventory(owner) == saved
        assert owner.execute("SELECT to_regprocedure('shicai.ai_daily_totals(text)')").fetchone() == (None,)
        with pytest.raises(ApiError) as exc:
            service.totals(day)
        assert exc.value.problem.code == "QUOTA_UNAVAILABLE"
        assert service.usage(bytes(32)).budget_available
        command.upgrade(config, REVISION)
        command.upgrade(config, REVISION)
        assert inventory(owner) == saved


def volume(cluster, service, day):
    with cluster.connect() as owner:
        owner.execute("""
            INSERT INTO shicai.ai_request
            SELECT %s, gen_random_uuid(), %s,
                   (ARRAY['success', 'failed', 'reserved', 'uncertain'])[n %% 4 + 1],
                   2, CASE WHEN n %% 4 < 2 THEN 1 END, now(), now() + interval '7 days'
            FROM generate_series(1, 10000) n
        """, (os.urandom(32), day.isoformat()))
    assert service.totals(day) == DailyTotals(day, 2500, 2500, 2500, 2500, 5000, 10000)


def rehearse(binaries: Path):
    if not __debug__:
        raise RuntimeError("Run without Python optimization so that assertions remain enabled")
    config = Config(str(API / "alembic.ini"))
    with temporary_postgres(binaries) as cluster, patch.dict(os.environ, SHICAI_MIGRATION_DSN=cluster.dsn()):
        command.upgrade(config, PREVIOUS)
        now = datetime.now(BEIJING)
        day = now.date()
        a, b, key = os.urandom(32), os.urandom(32), uuid4()
        dsn = cluster.dsn("shicai_app")
        with local_pool(dsn) as first, local_pool(dsn) as second:
            writer = QuotaService(PostgresLedger(first), clock=lambda: now)
            reader = QuotaService(PostgresLedger(second), clock=lambda: now)
            for subject, state, units in ((a, "success", 1), (b, "failed", 2)):
                request = uuid4()
                writer.reserve(subject, request)
                assert writer.finish(subject, request, state, units)
            writer.reserve(a, key)
            writer.reserve(b, key)
            assert writer.finish(b, key, "uncertain", None)
            migrate(cluster, config, reader, day)
            expected = DailyTotals(day, 1, 1, 1, 1, 3, 4)
            assert reader.totals() == expected
            now += timedelta(days=1)
            assert reader.totals() == DailyTotals(now.date(), 0, 0, 0, 0, 0, 0)
            # The read must neither wait for the quota lock nor observe a half-committed settlement.
            with writer.ledger.transaction(b, now.date().isoformat()) as tx:
                assert tx.finish(key, "failed", 0)
                assert reader.totals(day) == expected
            assert reader.totals(day) == DailyTotals(day, 1, 2, 1, 0, 3, 2)
            volume(cluster, reader, now.date())
            assert reader.totals(day) == DailyTotals(day, 1, 2, 1, 0, 3, 2)
        return dict(revision=REVISION, rollback_preserved=True, roles_verified=True, two_pools=True,
                    late_reconciliation=True, volume_rows=10000)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-bin", required=True, type=Path)
    print(json.dumps(rehearse(parser.parse_args().pg_bin), indent=2))
