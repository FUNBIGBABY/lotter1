"""Email challenge, account confirmation and session transactions for shicai_auth."""

from __future__ import annotations

import hmac
import secrets
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta
from math import ceil
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

from .db_pool import make_pool

if TYPE_CHECKING:
    from psycopg import Connection

CODE_TTL = 300
RESEND_SECONDS = 60
SESSION_TTL = 604800
REGISTRATION_TTL = 300
MAX_ATTEMPTS = 5
HOURLY_LIMIT = 5


class AuthError(Exception):
    def __init__(self, code: str, retry_after: int | None = None):
        self.code = code
        self.retry_after = retry_after
        super().__init__(code)


@dataclass(frozen=True, repr=False)
class Grant:
    token: str | None
    registration_token: str | None
    email: str


@dataclass(frozen=True, repr=False)
class Identity:
    user_id: UUID
    email: str


def _now(conn: Connection) -> datetime:
    # The transaction may have waited on a row or advisory lock.
    return conn.execute("SELECT clock_timestamp()").fetchone()[0]


def _cleanup(conn: Connection) -> None:
    # Keep challenges long enough to count all sends in the last hour. Limit
    # per-send maintenance and leave rows in use by other transactions alone.
    conn.execute("""
        DELETE FROM shicai.auth_challenge WHERE id IN (
            SELECT id FROM shicai.auth_challenge
            WHERE expires_at <= statement_timestamp() - interval '1 hour'
            ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED
        )
    """)
    conn.execute("""
        DELETE FROM shicai.auth_session WHERE token_hash IN (
            SELECT token_hash FROM shicai.auth_session
            WHERE expires_at <= statement_timestamp()
            ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED
        )
    """)


class AuthStore:
    def __init__(self, dsn: str, secret: bytes):
        if not isinstance(secret, bytes) or len(secret) < 32:
            raise ValueError("登录密钥至少需要 32 字节")
        self._secret = secret
        try:
            import psycopg
        except ImportError:
            raise AuthError("AUTH_UNAVAILABLE") from None
        try:
            # Parse locally so malformed credentials never reach pool worker logs.
            psycopg.conninfo.conninfo_to_dict(dsn)
            self._pool = make_pool(dsn)
            self._pool.open()
        except (ImportError, ValueError, psycopg.Error):
            raise AuthError("AUTH_UNAVAILABLE") from None

    def close(self) -> None:
        self._pool.close()

    @contextmanager
    def _transaction(self):
        import psycopg

        try:
            with self._pool.connection() as conn, conn.transaction():
                conn.execute("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
                conn.execute("SET LOCAL search_path = pg_catalog, shicai")
                conn.execute("SET LOCAL statement_timeout = '5s'")
                if conn.execute("SELECT session_user, current_user").fetchone() != ("shicai_auth", "shicai_auth"):
                    raise AuthError("AUTH_UNAVAILABLE")
                yield conn
        except psycopg.Error:
            raise AuthError("AUTH_UNAVAILABLE") from None

    def _mac(self, purpose: bytes, value: str) -> bytes:
        return hmac.digest(self._secret, purpose + b"\0" + value.encode(), "sha256")

    def issue(self, email: str) -> tuple[UUID, str]:
        """Issue for a normalized address. Delivery always occurs after commit."""
        with self._transaction() as conn:
            # There may be no challenge or user row to lock yet.
            conn.execute("SELECT pg_advisory_xact_lock(1936222564, hashtext(%s))", (email,))
            now = _now(conn)
            first, last, count = conn.execute("""
                SELECT min(issued_at), max(issued_at), count(*) FROM shicai.auth_challenge
                WHERE email_key = %s AND issued_at > %s
            """, (email, now - timedelta(hours=1))).fetchone()
            if last:
                allowed = last + timedelta(seconds=RESEND_SECONDS)
                if count >= HOURLY_LIMIT:
                    allowed = max(allowed, first + timedelta(hours=1))
                if now < allowed:
                    raise AuthError("RATE_LIMITED", ceil((allowed - now).total_seconds()))
            _cleanup(conn)
            conn.execute("""
                UPDATE shicai.auth_challenge SET consumed_at = coalesce(consumed_at, %s),
                    registration_hash = NULL
                WHERE email_key = %s AND (consumed_at IS NULL OR registration_hash IS NOT NULL)
            """, (now, email))
            challenge_id, code = uuid4(), f"{secrets.randbelow(1000000):06d}"
            conn.execute("""
                INSERT INTO shicai.auth_challenge(id, email_key, code_mac, issued_at, expires_at)
                VALUES (%s, %s, %s, %s, %s)
            """, (challenge_id, email, self._mac(b"code" + challenge_id.bytes, code),
                  now, now + timedelta(seconds=CODE_TTL)))
            return challenge_id, code

    def cancel(self, challenge_id: UUID) -> None:
        with self._transaction() as conn:
            conn.execute("""
                UPDATE shicai.auth_challenge SET consumed_at = clock_timestamp()
                WHERE id = %s AND consumed_at IS NULL
            """, (challenge_id,))

    def _login(self, conn: Connection, user_id: UUID, email: str, now: datetime) -> Grant:
        token = secrets.token_urlsafe(32)
        conn.execute("""
            INSERT INTO shicai.auth_session(token_hash, user_id, issued_at, expires_at)
            VALUES (%s, %s, %s, %s)
        """, (self._mac(b"session", token), user_id, now, now + timedelta(seconds=SESSION_TTL)))
        return Grant(token, None, email)

    def personal_login(self, owner: Identity) -> Grant:
        """Only accept a fresh sandbox or this process's single local profile."""
        with self._transaction() as conn:
            # Simultaneous first reads can race on the same server-owned id.
            # Never attach to a pre-existing account, even one with the same email.
            conn.execute("""
                INSERT INTO shicai.app_user(id, email_key)
                SELECT %s, %s WHERE NOT EXISTS (SELECT FROM shicai.app_user)
                ON CONFLICT DO NOTHING
            """, (owner.user_id, owner.email))
            if conn.execute("SELECT id, email_key FROM shicai.app_user LIMIT 2").fetchall() != [
                    (owner.user_id, owner.email)]:
                raise AuthError("AUTH_UNAVAILABLE")
            _cleanup(conn)
            return self._login(conn, owner.user_id, owner.email, _now(conn))

    def verify(self, challenge_id: UUID, code: str) -> Grant:
        with self._transaction() as conn:
            row = conn.execute("""
                SELECT email_key, code_mac, attempts, issued_at, expires_at, consumed_at
                FROM shicai.auth_challenge WHERE id = %s FOR UPDATE
            """, (challenge_id,)).fetchone()
            if not row:
                raise AuthError("CODE_INVALID")
            email, expected, attempts, issued, expires, consumed = row
            now = _now(conn)
            if consumed:
                raise AuthError("CODE_USED")
            if now >= expires:
                raise AuthError("CODE_EXPIRED")
            if attempts < MAX_ATTEMPTS and hmac.compare_digest(
                    expected, self._mac(b"code" + challenge_id.bytes, code)):
                user = conn.execute("SELECT id FROM shicai.app_user WHERE email_key = %s", (email,)).fetchone()
                pending = None if user else secrets.token_urlsafe(32)
                conn.execute("""
                    UPDATE shicai.auth_challenge SET consumed_at = %s, registration_hash = %s WHERE id = %s
                """, (now, self._mac(b"register", pending) if pending else None, challenge_id))
                return self._login(conn, user[0], email, now) if user else Grant(None, pending, email)
            if attempts < MAX_ATTEMPTS:
                attempts += 1
                conn.execute("UPDATE shicai.auth_challenge SET attempts = %s WHERE id = %s",
                             (attempts, challenge_id))
        # Commit a failed attempt before reporting it. Raising inside would roll it back.
        if attempts >= MAX_ATTEMPTS:
            retry = max(0, ceil(RESEND_SECONDS - (now - issued).total_seconds()))
            raise AuthError("RATE_LIMITED", retry)
        raise AuthError("CODE_INVALID")

    def register(self, registration_token: str) -> Grant:
        with self._transaction() as conn:
            row = conn.execute("""
                SELECT id, email_key, consumed_at FROM shicai.auth_challenge
                WHERE registration_hash = %s FOR UPDATE
            """, (self._mac(b"register", registration_token),)).fetchone()
            now = _now(conn)
            if not row or now >= row[2] + timedelta(seconds=REGISTRATION_TTL):
                raise AuthError("REGISTRATION_EXPIRED")
            challenge_id, email, _ = row
            user_id = uuid4()
            inserted = conn.execute("""
                INSERT INTO shicai.app_user(id, email_key) VALUES (%s, %s)
                ON CONFLICT (email_key) DO NOTHING
            """, (user_id, email))
            if not inserted.rowcount:
                raise AuthError("REGISTRATION_EXPIRED")
            conn.execute("UPDATE shicai.auth_challenge SET registration_hash = NULL WHERE id = %s",
                         (challenge_id,))
            return self._login(conn, user_id, email, now)

    def session(self, token: str) -> Identity | None:
        with self._transaction() as conn:
            row = conn.execute("""
                SELECT u.id, u.email_key FROM shicai.auth_session s
                JOIN shicai.app_user u ON u.id = s.user_id
                WHERE s.token_hash = %s AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
            """, (self._mac(b"session", token),)).fetchone()
            return Identity(*row) if row else None

    def logout(self, token: str) -> None:
        with self._transaction() as conn:
            conn.execute("""
                UPDATE shicai.auth_session SET revoked_at = clock_timestamp()
                WHERE token_hash = %s AND revoked_at IS NULL
            """, (self._mac(b"session", token),))
