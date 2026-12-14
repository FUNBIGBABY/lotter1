"""One shared pointer for API reads, scheduled publication and manual review."""

from __future__ import annotations

import os
from contextlib import contextmanager, nullcontext
from datetime import datetime
from pathlib import Path
from threading import Lock
from typing import TYPE_CHECKING, NamedTuple
from uuid import UUID

from .db_pool import make_pool
from .models import Snapshot
from .publication import BusyError, DatabaseManifest, exclusive, publish, read_file, read_pointer

if TYPE_CHECKING:
    from psycopg import Connection
    from psycopg_pool import ConnectionPool


def _dsn(role: str) -> str:
    value = os.environ.get(f"{role.upper()}_DSN", "").strip()
    if not value:
        raise ValueError(f"未配置 {role} 连接")
    return value


@contextmanager
def transaction(*, sync: bool = False, readonly: bool = False, reader: StoreReader | None = None):
    """The API only needs reader credentials. Never pass driver diagnostics to CLI logs."""
    role = "shicai_sync" if sync else "shicai_reader"
    try:
        import psycopg
    except ImportError:
        raise ValueError("请先安装数据库依赖") from None

    try:
        connection = (reader.pool().connection() if reader else
                      psycopg.connect(_dsn(role), autocommit=True, connect_timeout=5))
        with connection as conn, conn.transaction():
            if not sync or readonly:
                conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            conn.execute("SET LOCAL search_path = pg_catalog, shicai")
            conn.execute("SET LOCAL statement_timeout = '10s'")
            if conn.execute("SELECT session_user, current_user").fetchone() != (role, role):
                raise ValueError(f"需要独立的 {role} 连接")
            if sync and not readonly:
                if not conn.execute("SELECT pg_try_advisory_xact_lock(1936222563, 2)").fetchone()[0]:
                    raise BusyError("数据库已有发布任务")
            yield conn
    except ImportError:
        raise ValueError("请先安装数据库依赖") from None
    except psycopg.Error:
        raise ValueError("开奖数据库连接或事务失败") from None


def binding(conn: Connection) -> tuple[UUID, UUID | None] | None:
    return conn.execute("SELECT stream_id, writer_id FROM shicai.publication WHERE singleton").fetchone()


class _Version(NamedTuple):
    stream: UUID
    writer: UUID
    generation: int
    published_at: datetime


def _active(conn: Connection, pointer: DatabaseManifest) -> _Version:
    row = conn.execute("""
        SELECT stream_id, writer_id, revision, published_at FROM shicai.publication WHERE singleton
    """).fetchone()
    if not row or row[:2] != (pointer.stream_id, pointer.writer_id):
        raise ValueError("接管标识与数据库不符")
    version = _Version(*row)
    if (version.generation < pointer.baseline.generation
            or version.published_at < pointer.baseline.published_at):
        raise ValueError("数据库发布版本落后于接管版本")
    return version


class StoreReader:
    """Open the bounded pool lazily, once per app. File mode needs no DB driver."""

    def __init__(self, directory: Path):
        self.directory = directory
        self._pool: ConnectionPool | None = None
        self._cache: tuple[_Version, str] | None = None
        self._lock = Lock()

    def pool(self) -> ConnectionPool:
        from psycopg.conninfo import conninfo_to_dict

        with self._lock:
            if self._pool is None:
                dsn = _dsn("shicai_reader")
                # Catch malformed credentials here, before pool workers can log them.
                conninfo_to_dict(dsn)
                pool = make_pool(dsn)
                pool.open()
                self._pool = pool
            return self._pool

    def close(self) -> None:
        with self._lock:
            self._cache = None
            if self._pool is not None:
                self._pool.close()
                self._pool = None

    def read(self) -> Snapshot:
        pointer = read_pointer(self.directory)
        if pointer is None:
            raise FileNotFoundError("尚无已发布快照")
        if not isinstance(pointer, DatabaseManifest):
            return read_file(self.directory, pointer)

        from .db_draws import read_snapshot

        # Always confirm the live binding and generation before using the
        # last validated payload. Never cache a response, clock or replay flag.
        with transaction(reader=self) as conn:
            version = _active(conn, pointer)
            with self._lock:
                cached = self._cache
            if cached and cached[0] == version:
                return Snapshot.model_validate_json(cached[1])
            snapshot = read_snapshot(conn)
        if snapshot is None:
            raise ValueError("数据库缺少发布记录")
        payload = snapshot.model_dump_json()
        with self._lock:
            if (not self._cache or self._cache[0].writer != version.writer
                    or self._cache[0].generation < version.generation):
                self._cache = (version, payload)
        return snapshot


@contextmanager
def sync_store(directory: Path, *, check: bool):
    """Keep the same writer throughout a read/merge/commit, including pauses."""
    with (nullcontext() if check else exclusive(directory)):
        pointer = read_pointer(directory)
        if isinstance(pointer, DatabaseManifest):
            with transaction(sync=True, readonly=check) as conn:
                from .db_draws import read_snapshot, write_snapshot

                _active(conn, pointer)
                yield read_snapshot(conn), lambda candidate: write_snapshot(conn, candidate)
        else:
            current = read_file(directory, pointer) if pointer else None
            yield current, lambda candidate: publish(directory, candidate)
