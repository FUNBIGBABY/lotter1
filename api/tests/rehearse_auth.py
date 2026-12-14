"""Run U03 login checks against disposable, loopback-only PostgreSQL 16."""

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

import pytest
from alembic import command
from alembic.config import Config

from app.auth_store import (CODE_TTL, HOURLY_LIMIT, MAX_ATTEMPTS, REGISTRATION_TTL, RESEND_SECONDS,
                            SESSION_TTL, AuthError, AuthStore, Identity)
from tests.db_access_probe import denied
from tests.native_postgres import API, Cluster, temporary_postgres

REVISION = "0003_auth"
EMAIL = "trial+one@example.invalid"


def fails(code, fn, *args):
    with pytest.raises(AuthError) as error:
        fn(*args)
    assert error.value.code == code
    return error.value.retry_after


def race(fn, expected, *args):
    """Two connections, the same action, exactly one success."""
    barrier = Barrier(2, timeout=5)

    def run():
        barrier.wait()
        try:
            return fn(*args)
        except AuthError as exc:
            return exc

    with ThreadPoolExecutor(max_workers=2) as workers:
        first, second = workers.submit(run), workers.submit(run)
        results = (first.result(timeout=10), second.result(timeout=10))
    assert [value.code for value in results if isinstance(value, AuthError)] == [expected]
    return next(value for value in results if not isinstance(value, AuthError))


def elapse(owner, challenge_id, seconds=RESEND_SECONDS + 1):
    owner.execute("""
        UPDATE shicai.auth_challenge SET issued_at = issued_at - %s * interval '1 second',
            expires_at = expires_at - %s * interval '1 second'
        WHERE id = %s
    """, (seconds, seconds, challenge_id))


def login(owner, store: AuthStore, config: Config):
    challenge_id, code = race(store.issue, "RATE_LIMITED", EMAIL)
    assert len(code) == 6 and code.isascii() and code.isdigit()
    row = owner.execute("""
        SELECT code_mac, extract(epoch FROM expires_at-issued_at)
        FROM shicai.auth_challenge WHERE id=%s
    """, (challenge_id,)).fetchone()
    assert len(row[0]) == 32 and row[0] != code.encode() and row[1] == CODE_TTL
    pending = race(store.verify, "CODE_USED", challenge_id, code)
    assert pending.token is None and len(pending.registration_token) == 43 and pending.email == EMAIL
    assert owner.execute("SELECT count(*) FROM shicai.app_user").fetchone() == (0,)
    assert store.session(pending.registration_token) is None
    with pytest.raises(RuntimeError, match="pending account confirmations"):
        command.downgrade(config, "0002_handover")
    grant = race(store.register, "REGISTRATION_EXPIRED", pending.registration_token)
    assert grant.registration_token is None and len(grant.token) == 43 and grant.email == EMAIL
    fails("REGISTRATION_EXPIRED", store.register, grant.token)
    user = store.session(grant.token)
    assert isinstance(user, Identity) and user.email == EMAIL
    assert owner.execute("SELECT id, email_key, sync_version FROM shicai.app_user").fetchall() == [
        (user.user_id, EMAIL, 0)]
    saved = owner.execute("""
        SELECT token_hash, extract(epoch FROM expires_at-issued_at) FROM shicai.auth_session
    """).fetchone()
    assert len(saved[0]) == 32 and saved[0] != grant.token.encode() and saved[1] == SESSION_TTL
    elapse(owner, challenge_id)
    challenge_id, code = store.issue(EMAIL)
    other = race(store.verify, "CODE_USED", challenge_id, code)
    assert other.registration_token is None and other.token != grant.token
    assert store.session(other.token) == user
    store.logout(grant.token)
    store.logout(grant.token)
    assert store.session(grant.token) is None and store.session(other.token) == user
    owner.execute("""
        UPDATE shicai.auth_session SET issued_at = clock_timestamp() - interval '8 days',
            expires_at = clock_timestamp() WHERE revoked_at IS NULL
    """)
    assert store.session(other.token) is None
    assert owner.execute("SELECT count(*) FROM shicai.sheet").fetchone() == (0,)


def limits(owner, store: AuthStore):
    email = "limits@example.invalid"
    challenge_id, code = store.issue(email)
    assert 0 < fails("RATE_LIMITED", store.issue, email) <= RESEND_SECONDS
    wrong = f"{(int(code) + 1) % 1000000:06d}"
    for _ in range(MAX_ATTEMPTS - 1):
        fails("CODE_INVALID", store.verify, challenge_id, wrong)
    assert 0 < fails("RATE_LIMITED", store.verify, challenge_id, wrong) <= RESEND_SECONDS
    fails("RATE_LIMITED", store.verify, challenge_id, code)
    assert owner.execute("SELECT attempts FROM shicai.auth_challenge WHERE id=%s",
                         (challenge_id,)).fetchone() == (MAX_ATTEMPTS,)
    for _ in range(HOURLY_LIMIT - 1):
        elapse(owner, challenge_id)
        challenge_id, _ = store.issue(email)
    elapse(owner, challenge_id)
    assert RESEND_SECONDS < fails("RATE_LIMITED", store.issue, email) <= 3600


def invalidation(owner, store: AuthStore):
    email = "resend@example.invalid"
    old, old_code = store.issue(email)
    elapse(owner, old)
    new, code = store.issue(email)
    fails("CODE_USED", store.verify, old, old_code)
    pending = store.verify(new, code)
    elapse(owner, new)
    latest, code = store.issue(email)
    fails("REGISTRATION_EXPIRED", store.register, pending.registration_token)
    store.cancel(latest)
    fails("CODE_USED", store.verify, latest, code)
    fails("RATE_LIMITED", store.issue, email)

    expired, code = store.issue("expired@example.invalid")
    elapse(owner, expired, CODE_TTL + 1)
    fails("CODE_EXPIRED", store.verify, expired, code)
    elapse(owner, expired, 3600)
    challenge_id, code = store.issue("register@example.invalid")
    assert owner.execute("SELECT 1 FROM shicai.auth_challenge WHERE id=%s", (expired,)).fetchone() is None
    assert owner.execute("SELECT count(*) FROM shicai.auth_session WHERE revoked_at IS NULL").fetchone() == (0,)
    pending = store.verify(challenge_id, code)
    owner.execute("""
        UPDATE shicai.auth_challenge SET consumed_at = consumed_at - %s * interval '1 second' WHERE id=%s
    """, (REGISTRATION_TTL + 1, challenge_id))
    fails("REGISTRATION_EXPIRED", store.register, pending.registration_token)
    assert owner.execute("SELECT count(*) FROM shicai.app_user").fetchone() == (1,)


def expiry_while_waiting(owner, store: AuthStore):
    challenge_id, code = store.issue("waiting@example.invalid")
    with ThreadPoolExecutor(max_workers=1) as workers:
        with owner.transaction():
            owner.execute("SELECT id FROM shicai.auth_challenge WHERE id=%s FOR UPDATE", (challenge_id,))
            verify = workers.submit(store.verify, challenge_id, code)
            deadline = monotonic() + 3
            while not owner.execute("""
                SELECT EXISTS (SELECT FROM pg_locks
                    WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid)))
            """).fetchone()[0]:
                if monotonic() > deadline:
                    raise TimeoutError("Verification did not queue on challenge lock")
                sleep(0.01)
            owner.execute("UPDATE shicai.auth_challenge SET expires_at=clock_timestamp() WHERE id=%s",
                          (challenge_id,))
        fails("CODE_EXPIRED", verify.result, 5)


def exercise(cluster: Cluster):
    config = Config(str(API / "alembic.ini"))
    command.upgrade(config, REVISION)
    command.downgrade(config, "0002_handover")
    command.upgrade(config, REVISION)
    with cluster.connect("shicai_auth") as auth:
        denied(auth, "SELECT * FROM shicai.pick")
        denied(auth, "UPDATE shicai.auth_challenge SET code_mac = NULL")
    with cluster.connect("shicai_app") as app:
        denied(app, "SELECT registration_hash FROM shicai.auth_challenge")

    secret = secrets.token_bytes(32)
    with closing(AuthStore(cluster.dsn(), secret)) as wrong:
        fails("AUTH_UNAVAILABLE", wrong.issue, EMAIL)
    with cluster.connect() as owner, closing(AuthStore(cluster.dsn("shicai_auth"), secret)) as store:
        login(owner, store, config)
        limits(owner, store)
        invalidation(owner, store)
        expiry_while_waiting(owner, store)


def rehearse(binaries: Path) -> dict:
    if not __debug__:
        raise RuntimeError("Run without Python optimization so that assertions remain enabled")
    with temporary_postgres(binaries) as cluster:
        with patch.dict(os.environ, SHICAI_MIGRATION_DSN=cluster.dsn()):
            exercise(cluster)
    return dict(revision=REVISION, role_separation=True, concurrent_challenges=True,
                single_use_verification=True, explicit_registration=True, resend_invalidates=True,
                limits=True, expired_while_waiting=True, expired_cleanup=True,
                independent_sessions=True, logout=True, no_automatic_import=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-bin", required=True, type=Path)
    print(json.dumps(rehearse(parser.parse_args().pg_bin), indent=2))
