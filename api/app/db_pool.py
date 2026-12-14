"""Explicitly opened PostgreSQL pools for batch 3. Guest routes need no driver."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from math import isfinite
from typing import TYPE_CHECKING
from uuid import UUID

if TYPE_CHECKING:
    from psycopg import Connection
    from psycopg_pool import ConnectionPool


def make_pool(conninfo: str, *, max_size: int = 2, max_waiting: int = 4,
              timeout: float = 2.0) -> ConnectionPool:
    """Return a closed pool. Use one context per process and database role."""
    if not isinstance(conninfo, str) or not conninfo.strip():
        raise ValueError("请指定连接信息")
    # psycopg_pool treats max_waiting=0 as an unlimited queue.
    if any(type(limit) is not int or limit < 1 for limit in (max_size, max_waiting)):
        raise ValueError("连接数和等待队列上限须为正整数")
    if type(timeout) not in (int, float) or not isfinite(timeout) or timeout <= 0:
        raise ValueError("等待超时须为有限正数")

    from psycopg_pool import ConnectionPool

    return ConnectionPool(
        conninfo, open=False, min_size=0, max_size=max_size,
        max_waiting=max_waiting, timeout=timeout,
        kwargs={"autocommit": True}, check=ConnectionPool.check_connection,
    )


@contextmanager
def account_transaction(pool: ConnectionPool, user_id: UUID) -> Iterator[Connection]:
    """Use only the user resolved from a verified session, never request data."""
    if not isinstance(user_id, UUID):
        raise TypeError("账号标识须为 UUID")
    with pool.connection() as conn, conn.transaction():
        # true scopes the identity to this transaction, including rollback.
        conn.execute("SELECT pg_catalog.set_config('shicai.user_id', %s, true)", (str(user_id),))
        yield conn
