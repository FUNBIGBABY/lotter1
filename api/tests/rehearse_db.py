"""Run with python -m tests.rehearse_db --pg-bin PATH from api/."""

import argparse
import hashlib
import json
import os
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch

from alembic import command
from alembic.config import Config
from psycopg import sql

from tests.db_access_probe import lock_boundary, permissions, seed
from tests.db_pool_probe import probe
from tests.native_postgres import API, Cluster, temporary_postgres

REVISION = "0001_batch3"


def checks(conn, source: Path, expected: int) -> int:
    results = []
    cursor = conn.execute(source.read_text(encoding="utf8"), prepare=False)
    while True:
        if cursor.description:
            results.extend(cursor.fetchall())
        if not cursor.nextset():
            break
    assert results == [(expected,)], results
    return expected


def migrate(cluster: Cluster) -> dict:
    config = Config(str(API / "alembic.ini"))
    with patch.dict(os.environ, SHICAI_MIGRATION_DSN=cluster.dsn()):
        command.upgrade(config, REVISION)
        command.downgrade(config, "base")
        with cluster.connect() as owner:
            assert owner.execute("SELECT to_regnamespace('shicai')").fetchone() == (None,)
        command.upgrade(config, REVISION)
        command.upgrade(config, REVISION)

    with cluster.connect(db="reference") as example:
        reference = API.parent / "docs/sql"
        example.execute((reference / "schema.sql").read_text(encoding="utf8"), prepare=False)
        original = checks(example, reference / "smoke.sql", 34)
    with cluster.connect() as owner, owner.transaction(force_rollback=True):
        actual = checks(owner, API / "tests/sql/u01_checks.sql", 63)
    return {"revision": REVISION, "reference_checks": original, "batch3_checks": actual,
            "empty_downgrade_and_repeat_upgrade": True}


def inventory(cluster: Cluster, db: str) -> dict:
    """Fingerprint all rows, including users and receipts, without emitting contents."""
    with cluster.connect(db=db) as owner, owner.transaction():
        assert owner.execute("SELECT version_num FROM public.shicai_alembic_version").fetchall() == [(REVISION,)]
        tables = owner.execute("""
            SELECT tablename FROM pg_tables WHERE schemaname='shicai' ORDER BY tablename
        """).fetchall()
        assert len(tables) == 15
        digests = {}
        for (table,) in tables:
            statement = sql.SQL('SELECT to_jsonb(t)::text COLLATE "C" FROM shicai.{} t ORDER BY 1')
            rows = owner.execute(statement.format(sql.Identifier(table))).fetchall()
            assert rows, f"Missing fixture rows for {table}"
            digests[table] = (len(rows), hashlib.sha256(json.dumps(rows).encode()).digest())
        return digests


def restore(cluster: Cluster) -> dict:
    original = inventory(cluster, "trial")
    with patch.dict(os.environ, SHICAI_MIGRATION_DSN=cluster.dsn()):
        try:
            command.downgrade(Config(str(API / "alembic.ini")), "base")
        except RuntimeError as exc:
            if "Refusing to downgrade a nonempty" not in str(exc):
                raise
        else:
            raise AssertionError("A populated schema was dropped")
    assert original == inventory(cluster, "trial")
    archive = cluster.root / "shicai.dump"
    cluster.run("pg_dump", "--format=custom", "--file", archive, "--dbname=trial", owner=True)
    cluster.run("pg_restore", "--single-transaction", "--exit-on-error", "--no-owner",
                "--dbname=restored", archive, owner=True)
    assert inventory(cluster, "restored") == original
    permissions(cluster, "restored")
    return {"tables_matched": len(original), "rows_matched": sum(n for n, _ in original.values()),
            "archive_bytes": archive.stat().st_size, "permissions_rechecked": True,
            "nonempty_downgrade_blocked": True}


def footprint(cluster: Cluster) -> dict:
    # Exercise the runtime roles together, not just max_connections in isolation.
    with ExitStack() as stack:
        roles = ("shicai_reader", "shicai_sync", "shicai_auth", "shicai_app", "shicai_app")
        for role in roles:
            client = stack.enter_context(cluster.connect(role))
            assert client.execute("SELECT 1").fetchone() == (1,)
        conn = stack.enter_context(cluster.connect())
        row = conn.execute("""
            SELECT current_setting('server_version'), current_setting('max_connections')::int,
                   current_setting('superuser_reserved_connections')::int +
                   current_setting('reserved_connections')::int,
                   (SELECT sum(numbackends)::int FROM pg_stat_database),
                   current_setting('shared_buffers'), pg_database_size(current_database()),
                   sum(pg_total_relation_size(c.oid))::bigint
            FROM pg_class c WHERE relnamespace='shicai'::regnamespace AND relkind='r'
        """).fetchone()
        # The ordinary migration role cannot inspect other sessions' backend
        # details. Aggregate counts remain available without extra privileges.
        assert row[3] >= len(roles) + 1, row
        spare = row[1] - row[2] - row[3]
        assert spare > 0
    return dict(zip(("server_version", "max_connections", "reserved", "connected", "shared_buffers",
                     "db_bytes", "tables_bytes"), row), remaining_slots=spare)


def rehearse(binaries: Path) -> dict:
    if not __debug__:
        raise RuntimeError("Run without Python optimization so that assertions remain enabled")
    with temporary_postgres(binaries) as cluster:
        report = migrate(cluster)
        seed(cluster)
        permissions(cluster, "trial")
        lock_boundary(cluster)
        report.update(permissions=True, waiting_past_cutoff_rejected=True,
                      pool=probe(cluster.dsn("shicai_app")), footprint=footprint(cluster),
                      recovery=restore(cluster))
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-bin", type=Path, required=True)
    print(json.dumps(rehearse(parser.parse_args().pg_bin), indent=2))
