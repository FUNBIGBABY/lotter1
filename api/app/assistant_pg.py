"""Optional PostgreSQL ledger for the loopback-only assistant trial."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from datetime import date, datetime
from typing import TYPE_CHECKING
from uuid import UUID

from .assistant_quota import DailyTotals
from .db_pool import make_pool

if TYPE_CHECKING:
    from psycopg import Connection
    from psycopg_pool import ConnectionPool


def local_pool(dsn: str) -> ConnectionPool:
    """Return a closed application pool. Never inherit a remote host from libpq."""
    try:
        import psycopg
        from psycopg.conninfo import conninfo_to_dict, make_conninfo
    except ImportError:
        raise ValueError("本机数据库试用需要 PostgreSQL 依赖") from None
    try:
        cfg = conninfo_to_dict(dsn)
        address = "127.0.0.1"
        if (cfg.get("host") != address or cfg.get("hostaddr", address) != address
                or cfg.get("user") != "shicai_app" or "service" in cfg
                or not cfg.get("dbname", "").strip()):
            raise ValueError
        port = int(cfg.get("port", "5432"))
        if not 1 <= port <= 65535:
            raise ValueError
        cfg.update(hostaddr=address, port=str(port), connect_timeout="3")
        return make_pool(make_conninfo(**cfg))
    except (TypeError, ValueError, psycopg.Error):
        raise ValueError("请使用本机 127.0.0.1 上的独立试用库和 shicai_app 身份") from None


class PostgresLedger:
    def __init__(self, pool: ConnectionPool):
        self._pool = pool

    @contextmanager
    def _connection(self) -> Iterator[Connection]:
        with self._pool.connection() as conn, conn.transaction():
            # The first read after obtaining the lock must see all earlier
            # reservations, including those committed while we were waiting.
            conn.execute("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
            conn.execute("SET LOCAL search_path = pg_catalog, shicai")
            conn.execute("SET LOCAL statement_timeout = '3s'")
            if conn.execute("SELECT session_user, current_user").fetchone() != ("shicai_app", "shicai_app"):
                raise RuntimeError("计次数据库角色不符")
            yield conn

    def totals(self, day: date) -> DailyTotals:
        # One statement sees a consistent snapshot without holding the admission lock.
        with self._connection() as conn:
            row = conn.execute("SELECT * FROM shicai.ai_daily_totals(%s)", (day.isoformat(),)).fetchone()
        return DailyTotals(day, *map(int, row))

    @contextmanager
    def transaction(self, subject: bytes, window: str) -> Iterator[_Transaction]:
        with self._connection() as conn:
            conn.execute("SELECT pg_advisory_xact_lock(1936222563, 3)")
            conn.execute("SELECT set_config('shicai.subject_mac', %s, true)", (subject.hex(),))
            yield _Transaction(conn, subject, window)


class _Transaction:
    def __init__(self, conn: Connection, subject: bytes, window: str):
        self.conn, self.subject, self.window = conn, subject, window

    def state(self, request_id: UUID) -> str | None:
        row = self.conn.execute("""
            SELECT state FROM shicai.ai_request WHERE subject_mac = %s AND request_id = %s
        """, (self.subject, request_id)).fetchone()
        return row[0] if row else None

    def usage(self) -> tuple[int, int, int]:
        success, pending, units = self.conn.execute("""
            SELECT count(*) FILTER (WHERE state = 'success'),
                   count(*) FILTER (WHERE state IN ('reserved', 'uncertain')),
                   shicai.ai_budget_used(%s)
            FROM shicai.ai_request WHERE subject_mac = %s AND window_id = %s
        """, (self.window, self.subject, self.window)).fetchone()
        return success, pending, int(units)

    def insert(self, request_id: UUID, units: int, created_at: datetime, expires_at: datetime) -> None:
        self.conn.execute("""
            INSERT INTO shicai.ai_request
                (subject_mac, request_id, window_id, state, reserved_units, created_at, expires_at)
            VALUES (%s, %s, %s, 'reserved', %s, %s, %s)
        """, (self.subject, request_id, self.window, units, created_at, expires_at))

    def finish(self, request_id: UUID, state: str, charged_units: int | None) -> bool:
        # Late reconciliation targets the original request, even after midnight.
        updated = self.conn.execute("""
            UPDATE shicai.ai_request SET state = %s, charged_units = %s
            WHERE subject_mac = %s AND request_id = %s AND reserved_units >= %s
              AND (state = 'reserved' OR (state = 'uncertain' AND %s IN ('success', 'failed')))
        """, (state, charged_units, self.subject, request_id, charged_units or 0, state))
        return updated.rowcount == 1

    def withhold(self, request_id: UUID) -> bool:
        # The provider cost is final even if the answer can no longer be shown.
        return self.conn.execute("""
            UPDATE shicai.ai_request SET state = 'failed'
            WHERE subject_mac = %s AND request_id = %s AND state = 'success'
        """, (self.subject, request_id)).rowcount == 1

    def cleanup(self, now: datetime, limit: int) -> int:
        return self.conn.execute("SELECT shicai.cleanup_ai_requests(%s, %s)", (now, limit)).fetchone()[0]
