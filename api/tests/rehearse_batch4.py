"""Verify the I01 schema on a disposable loopback PostgreSQL 16 instance."""

import argparse
import hashlib
import json
import os
from pathlib import Path
from unittest.mock import patch
from uuid import UUID, uuid4

import pytest
from alembic import command
from alembic.config import Config
from psycopg import errors, sql

from app.db_pool import account_transaction, make_pool
from tests.db_access_probe import USERS, denied, permissions, seed
from tests.native_postgres import API, Cluster, temporary_postgres

PREVIOUS = "0004_imports"
REVISION = "0005_batch4"
NEW = ("conversation", "message", "preference", "ai_request")
CHAT = UUID(int=100)
ADD_CHAT = """
    INSERT INTO shicai.conversation(user_id,id,title,updated_at)
    VALUES (%s,%s,'fixture',now())
"""
ADD_MESSAGE = """
    INSERT INTO shicai.message(user_id,conversation_id,ordinal,role,body,cards,code,created_at)
    VALUES (%s,%s,%s,%s,'fixture',%s,%s,now())
"""
ADD_PREF = "INSERT INTO shicai.preference VALUES (%s,%s,%s,%s,now())"
ADD_REQUEST = """
    INSERT INTO shicai.ai_request
    VALUES (%s,%s,'trial','reserved',2,NULL,now(),now()+interval '1 hour')
"""


def inventory(conn, *, legacy=False):
    """Compare every account, issue and receipt without logging contents."""
    digests = {}
    for (name,) in conn.execute("SELECT tablename FROM pg_tables WHERE schemaname='shicai'"):
        if legacy and name in NEW:
            continue
        columns = "to_jsonb(t)"
        if legacy and name == "app_user":
            columns += " - 'memory_enabled' - 'memory_version'"
        query = sql.SQL('SELECT ({})::text COLLATE "C" FROM shicai.{} t ORDER BY 1')
        rows = conn.execute(query.format(sql.SQL(columns), sql.Identifier(name))).fetchall()
        digests[name] = (len(rows), hashlib.sha256(json.dumps(rows).encode()).digest())
    assert len(digests) == (15 if legacy else 19)
    return digests


def protect(owner, config):
    saved = inventory(owner)
    with pytest.raises(RuntimeError, match="existing batch 4"):
        command.downgrade(config, PREVIOUS)
    assert owner.execute("SELECT version_num FROM public.shicai_alembic_version").fetchone() == (REVISION,)
    assert inventory(owner) == saved


def round_trip(cluster, config):
    command.upgrade(config, REVISION)
    command.downgrade(config, "base")
    command.upgrade(config, PREVIOUS)
    seed(cluster)
    with cluster.connect() as owner:
        owner.execute("""
            UPDATE shicai.write_receipt SET entity='import',import_statuses=ARRAY['imported','closed']
            WHERE user_id=%s
        """, (USERS[0],))
        before = inventory(owner, legacy=True)
        command.upgrade(config, REVISION)
        upgraded = inventory(owner)
        assert all(upgraded[name][0] == 0 for name in NEW)
        assert inventory(owner, legacy=True) == before
        command.downgrade(config, PREVIOUS)
        assert owner.execute("SELECT count(*) FROM pg_tables WHERE schemaname='shicai'").fetchone() == (15,)
        with pytest.raises(errors.UndefinedColumn):
            owner.execute("SELECT memory_enabled FROM shicai.app_user")
        assert inventory(owner, legacy=True) == before
        command.upgrade(config, REVISION)
        command.upgrade(config, REVISION)
        assert inventory(owner, legacy=True) == before
        defaults = "SELECT memory_enabled,memory_version FROM shicai.app_user"
        assert owner.execute(defaults).fetchall() == [(False, 0)] * 2
        with owner.transaction(force_rollback=True):
            owner.execute("INSERT INTO shicai.app_user(id,email_key) VALUES (gen_random_uuid(),'new@example.invalid')")
            assert owner.execute(defaults).fetchall() == [(False, 0)] * 3
        # Each of these must independently prevent a downgrade, including
        # memory switched off again and preferences currently hidden by RLS.
        for enabled, version in [(True, 0), (False, 2)]:
            owner.execute("UPDATE shicai.app_user SET memory_enabled=%s, memory_version=%s", (enabled, version))
            protect(owner, config)
        owner.execute("UPDATE shicai.app_user SET memory_version=0")
        owner.execute(ADD_PREF, (USERS[0], "red", 16, "like"))
        protect(owner, config)
        owner.execute("DELETE FROM shicai.preference")
        owner.execute(ADD_REQUEST, (os.urandom(32), uuid4()))
        protect(owner, config)
        owner.execute("DELETE FROM shicai.ai_request")
        owner.execute(ADD_CHAT, (USERS[0], CHAT))
        protect(owner, config)
        owner.execute("DELETE FROM shicai.conversation")
        assert inventory(owner, legacy=True) == before


def check_constraints(cluster):
    with cluster.connect() as owner, owner.transaction(force_rollback=True):
        owner.execute(ADD_CHAT, (USERS[0], CHAT))
        owner.execute(ADD_MESSAGE, (USERS[0], CHAT, 1, "user", "[]", None))
        owner.execute(ADD_REQUEST, (os.urandom(32), uuid4()))
        owner.execute(ADD_PREF, (USERS[0], "blue", 16, "keep"))
        invalid = [
            "UPDATE shicai.app_user SET memory_version=-1",
            "UPDATE shicai.preference SET color='other'",
            "UPDATE shicai.preference SET num=0",
            "UPDATE shicai.preference SET num=17",
            "UPDATE shicai.preference SET color='red',num=34",
            "UPDATE shicai.preference SET choice='unknown'",
            "UPDATE shicai.conversation SET version=0",
            "UPDATE shicai.conversation SET title=' '",
            "UPDATE shicai.message SET ordinal=0",
            "UPDATE shicai.message SET role='system'",
            "UPDATE shicai.message SET cards='{}',code='101'",
            "UPDATE shicai.message SET cards='[{}]'",
            "UPDATE shicai.message SET body=''",
            "UPDATE shicai.ai_request SET subject_mac='invalid'",
            "UPDATE shicai.ai_request SET window_id=''",
            "UPDATE shicai.ai_request SET state='unknown'",
            "UPDATE shicai.ai_request SET reserved_units=-1",
            "UPDATE shicai.ai_request SET state='success',charged_units=-1",
            "UPDATE shicai.ai_request SET state='success'",
            "UPDATE shicai.ai_request SET state='failed'",
            "UPDATE shicai.ai_request SET state='uncertain',charged_units=1",
            "UPDATE shicai.ai_request SET expires_at=created_at",
            "UPDATE shicai.ai_request SET expires_at='infinity'",
        ]
        for stmt in invalid:
            with pytest.raises(errors.CheckViolation), owner.transaction(force_rollback=True):
                owner.execute(stmt)
        with pytest.raises(errors.ForeignKeyViolation), owner.transaction(force_rollback=True):
            owner.execute("UPDATE shicai.message SET code='999'")
        for table in NEW:
            with pytest.raises(errors.UniqueViolation), owner.transaction(force_rollback=True):
                owner.execute(f"INSERT INTO shicai.{table} SELECT * FROM shicai.{table}")
        return len(invalid) + 1 + len(NEW)


def check_access(cluster, db):
    permissions(cluster, db)
    for role in ("shicai_auth", "shicai_sync", "shicai_reader"):
        with cluster.connect(role, db) as conn:
            for table in NEW:
                denied(conn, f"SELECT * FROM shicai.{table}")
            denied(conn, "SELECT memory_enabled FROM shicai.app_user")
            denied(conn, "UPDATE shicai.app_user SET memory_enabled=true")
            denied(conn, """
                INSERT INTO shicai.app_user(id,email_key,memory_enabled)
                VALUES (gen_random_uuid(),'trial@example.invalid',true)
            """)
    with cluster.connect("shicai_app", db) as conn:
        for table in NEW:
            assert conn.execute(f"SELECT * FROM shicai.{table}").fetchall() == []
            denied(conn, f"TRUNCATE shicai.{table}")
        denied(conn, ADD_CHAT, (USERS[0], CHAT))
        denied(conn, ADD_REQUEST, (os.urandom(32), uuid4()))
        with conn.transaction():
            conn.execute("SELECT set_config('shicai.user_id',%s,true)", (str(USERS[1]),))
            assert conn.execute("SELECT user_id FROM shicai.message").fetchall() == [(USERS[1],)] * 2
            assert conn.execute("SELECT user_id FROM shicai.preference").fetchall() == [(USERS[1],)] * 2
            assert conn.execute("SELECT * FROM shicai.ai_request").fetchall() == []
        assert {c.name for c in conn.execute("SELECT * FROM shicai.ai_request LIMIT 0").description} == {
            "subject_mac", "request_id", "window_id", "state", "reserved_units", "charged_units",
            "created_at", "expires_at",
        }
        assert set(conn.execute("""
            SELECT indexname FROM pg_indexes WHERE schemaname='shicai' AND tablename IN ('ai_request','conversation')
        """).fetchall()) >= {("conversation_recent",), ("ai_subject_window",), ("ai_budget_window",), ("ai_cleanup",)}


def personal_data(cluster):
    with make_pool(cluster.dsn("shicai_app"), max_size=1) as pool:
        for user, other in (USERS, USERS[::-1]):
            with account_transaction(pool, user) as conn:
                defaults = "SELECT memory_enabled,memory_version FROM shicai.app_user"
                assert conn.execute(defaults).fetchall() == [(False, 0)]
                denied(conn, ADD_PREF, (user, "red", 16, "keep"))
                denied(conn, ADD_CHAT, (other, uuid4()))
                assert conn.execute("SELECT * FROM shicai.conversation").fetchall() == []
                assert conn.execute("SELECT * FROM shicai.message").fetchall() == []
                if user == USERS[1]:
                    # Reuse the other user's id before creating our own conversation.
                    with pytest.raises(errors.ForeignKeyViolation), conn.transaction(force_rollback=True):
                        conn.execute(ADD_MESSAGE, (user, CHAT, 1, "user", "[]", None))
                conn.execute(ADD_CHAT, (user, CHAT))
                conn.execute(ADD_MESSAGE, (user, CHAT, 1, "user", "[]", None))
                conn.execute(ADD_MESSAGE, (user, CHAT, 2, "assistant", '[{"reds":[1,5,8,15,23,30],"blue":8}]', "101"))
                denied(conn, ADD_MESSAGE, (other, CHAT, 3, "user", "[]", None))
                denied(conn, "UPDATE shicai.message SET body='changed'")
                denied(conn, "DELETE FROM shicai.message")
                assert conn.execute("UPDATE shicai.app_user SET memory_enabled=true,memory_version=1").rowcount == 1
                conn.execute(ADD_PREF, (user, "red", 16, "keep"))
                conn.execute(ADD_PREF, (user, "blue", 16, "exclude"))
                denied(conn, ADD_PREF, (other, "red", 17, "like"))
                conn.execute("UPDATE shicai.app_user SET memory_enabled=false,memory_version=2")
                assert conn.execute("SELECT * FROM shicai.preference").fetchall() == []
                assert conn.execute("DELETE FROM shicai.preference").rowcount == 0
                assert conn.execute("UPDATE shicai.preference SET choice='like'").rowcount == 0
                messages = conn.execute("SELECT ordinal,code FROM shicai.message ORDER BY ordinal").fetchall()
                assert messages == [(1, None), (2, "101")]
                conn.execute("UPDATE shicai.app_user SET memory_enabled=true,memory_version=3")
                assert conn.execute("SELECT count(*) FROM shicai.preference").fetchone() == (2,)
            with pool.connection() as conn:
                assert conn.execute("SELECT * FROM shicai.message").fetchall() == []
                assert conn.execute("SELECT * FROM shicai.preference").fetchall() == []
        with account_transaction(pool, USERS[0]) as conn:
            assert conn.execute("DELETE FROM shicai.conversation").rowcount == 1
            assert conn.execute("SELECT * FROM shicai.message").fetchall() == []
            assert conn.execute("SELECT count(*) FROM shicai.preference").fetchone() == (2,)
            assert conn.execute("SELECT count(*) FROM shicai.pick").fetchone() == (1,)
        with account_transaction(pool, USERS[1]) as conn:
            assert conn.execute("SELECT count(*) FROM shicai.message").fetchone() == (2,)
            # Exercise the independent deletion in the opposite direction.
            with conn.transaction(force_rollback=True):
                conn.execute("DELETE FROM shicai.pick")
                assert conn.execute("SELECT count(*) FROM shicai.message").fetchone() == (2,)


def accounting(cluster):
    request = uuid4()
    macs = (os.urandom(32), os.urandom(32))
    with cluster.connect("shicai_app") as conn:
        for mac, other in (macs, macs[::-1]):
            with conn.transaction():
                conn.execute("SELECT set_config('shicai.subject_mac',%s,true)", (mac.hex(),))
                assert conn.execute("SELECT * FROM shicai.ai_request").fetchall() == []
                conn.execute(ADD_REQUEST, (mac, request))
                denied(conn, ADD_REQUEST, (other, uuid4()))
                denied(conn, "UPDATE shicai.ai_request SET reserved_units=0")
                denied(conn, "DELETE FROM shicai.ai_request")
                assert conn.execute("UPDATE shicai.ai_request SET state='uncertain'").rowcount == 1
                state = "success" if mac == macs[0] else "failed"
                conn.execute("UPDATE shicai.ai_request SET state=%s,charged_units=1", (state,))
                assert conn.execute("SELECT state FROM shicai.ai_request").fetchall() == [(state,)]
            assert conn.execute("SELECT * FROM shicai.ai_request").fetchall() == []


def rehearse(binaries: Path) -> dict:
    if not __debug__:
        raise RuntimeError("Run without Python optimization so that assertions remain enabled")
    config = Config(str(API / "alembic.ini"))
    with temporary_postgres(binaries) as cluster, patch.dict(os.environ, SHICAI_MIGRATION_DSN=cluster.dsn()):
        round_trip(cluster, config)
        rejected = check_constraints(cluster)
        personal_data(cluster)
        accounting(cluster)
        check_access(cluster, "trial")
        with cluster.connect() as owner:
            protect(owner, config)
            saved = inventory(owner)
        archive = cluster.root / "batch4.dump"
        cluster.run("pg_dump", "--format=custom", "--file", archive, "--dbname=trial", owner=True)
        cluster.run("pg_restore", "--single-transaction", "--exit-on-error", "--no-owner",
                    "--dbname=restored", archive, owner=True)
        with cluster.connect(db="restored") as restored:
            assert inventory(restored) == saved
            assert restored.execute("SELECT version_num FROM public.shicai_alembic_version").fetchone() == (REVISION,)
        check_access(cluster, "restored")
        return dict(revision=REVISION, previous_preserved=True, invalid_rejected=rejected,
                    memory_off=True, account_isolation=True, subject_isolation=True, protected_downgrade=True,
                    restored_tables=len(saved), restored_rows=sum(n for n, _ in saved.values()))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-bin", required=True, type=Path)
    print(json.dumps(rehearse(parser.parse_args().pg_bin), indent=2))
