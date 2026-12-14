"""Check U07 upgrade, rollback and access on disposable loopback PostgreSQL 16."""

import argparse
import json
import os
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import pytest
from alembic import command
from alembic.config import Config
from psycopg import errors

from app.db_pool import account_transaction, make_pool
from tests.db_access_probe import USERS, denied
from tests.native_postgres import API, Cluster, temporary_postgres

PREVIOUS = "0003_auth"
REVISION = "0004_imports"
LEGACY = """
    INSERT INTO shicai.write_receipt(user_id, request_id, payload_mac, entity, entity_key, revision, accepted_at)
    VALUES (%s, %s, 'x', %s, 'fixture', %s, now())
"""
INSERT = """
    INSERT INTO shicai.write_receipt(user_id, request_id, payload_mac, entity, entity_key, revision,
                                     accepted_at, import_statuses)
    VALUES (%s, %s, 'x', %s, 'fixture', %s, now(), %s::text[])
"""
STATUSES = ["imported", "duplicate", "conflict", "closed", "unknown_issue", "invalid"]


def round_trip(cluster: Cluster, config: Config):
    command.upgrade(config, PREVIOUS)
    with cluster.connect("shicai_auth") as auth:
        for user in USERS:
            auth.execute("INSERT INTO shicai.app_user(id,email_key) VALUES (%s,%s)",
                         (user, f"user{user.int}@example.invalid"))
    with cluster.connect() as owner:
        for entity in ("sheet", "import"):
            owner.execute(LEGACY, (USERS[0], uuid4(), entity, 1))
        query = "SELECT * FROM shicai.write_receipt ORDER BY request_id"
        original = owner.execute(query).fetchall()
        command.upgrade(config, REVISION)
        assert owner.execute(query).fetchall() == [(*row, None) for row in original]
        command.downgrade(config, PREVIOUS)
        assert owner.execute(query).fetchall() == original
        with pytest.raises(errors.CheckViolation):
            owner.execute(LEGACY, (USERS[0], uuid4(), "import", 0))
        command.upgrade(config, REVISION)
        assert owner.execute(query).fetchall() == [(*row, None) for row in original]


def check_receipts(cluster: Cluster):
    for role in ("shicai_auth", "shicai_reader", "shicai_sync"):
        with cluster.connect(role) as restricted:
            denied(restricted, "SELECT import_statuses FROM shicai.write_receipt")
            denied(restricted, INSERT, (USERS[0], uuid4(), "import", 1, STATUSES))

    first, second = USERS
    request = uuid4()
    with make_pool(cluster.dsn("shicai_app"), max_size=1) as pool:
        with account_transaction(pool, first) as conn:
            conn.execute(LEGACY, (first, uuid4(), "draft", 2))
            conn.execute(INSERT, (first, request, "import", 3, STATUSES))
            denied(conn, "UPDATE shicai.write_receipt SET import_statuses=NULL")
            denied(conn, "DELETE FROM shicai.write_receipt")
            denied(conn, INSERT, (second, uuid4(), "import", 1, STATUSES))
            invalid = [
                ("sheet", 0, None), ("draft", 1, ["duplicate"]), ("import", 0, None),
                ("import", -1, ["invalid"]), ("import", 1, []), ("import", 1, ["closed"] * 2002),
                ("import", 1, ["closed", None]), ("import", 1, [["invalid"]]),
                ("import", 1, "[0:0]={invalid}"), ("import", 1, ["01 02 03 04 05 06 + 07"]),
            ]
            for entity, revision, statuses in invalid:
                with pytest.raises(errors.CheckViolation), conn.transaction(force_rollback=True):
                    conn.execute(INSERT, (first, uuid4(), entity, revision, statuses))
            assert conn.execute("""
                SELECT import_statuses FROM shicai.write_receipt WHERE request_id=%s
            """, (request,)).fetchone() == (STATUSES,)
        with account_transaction(pool, second) as conn:
            assert conn.execute("SELECT count(*) FROM shicai.write_receipt").fetchone() == (0,)
            # A new account may have no corresponding change_log revision.
            conn.execute(INSERT, (second, request, "import", 0, ["closed"] * 2001))
            assert conn.execute("""
                SELECT revision, cardinality(import_statuses) FROM shicai.write_receipt
            """).fetchall() == [(0, 2001)]
        with pool.connection() as conn:
            assert conn.execute("SELECT count(*) FROM shicai.write_receipt").fetchone() == (0,)
    return len(invalid)


def rehearse(binaries: Path) -> dict:
    if not __debug__:
        raise RuntimeError("Run without Python optimization so that assertions remain enabled")
    config = Config(str(API / "alembic.ini"))
    with temporary_postgres(binaries) as cluster, patch.dict(os.environ, SHICAI_MIGRATION_DSN=cluster.dsn()):
        round_trip(cluster, config)
        rejected = check_receipts(cluster)
        with cluster.connect() as owner:
            query = "SELECT * FROM shicai.write_receipt ORDER BY user_id, request_id"
            saved = owner.execute(query).fetchall()
            with pytest.raises(RuntimeError, match="existing import outcomes"):
                command.downgrade(config, PREVIOUS)
            assert owner.execute(query).fetchall() == saved
            assert owner.execute("SELECT version_num FROM public.shicai_alembic_version").fetchone() == (REVISION,)
    return dict(revision=REVISION, legacy_round_trip=True, invalid_rejected=rejected, isolation=True,
                zero_revision=True, protected_downgrade=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-bin", required=True, type=Path)
    print(json.dumps(rehearse(parser.parse_args().pg_bin), indent=2))
