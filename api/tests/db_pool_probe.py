"""Exercise real PostgreSQL connections against an isolated rehearsal cluster."""

from concurrent.futures import ThreadPoolExecutor
from threading import Event
from time import perf_counter, sleep
from uuid import uuid4

from psycopg.errors import DivisionByZero
from psycopg_pool import PoolTimeout, TooManyRequests

from app.db_pool import account_transaction, make_pool


def _identity(conn):
    return conn.execute(
        "SELECT nullif(current_setting('shicai.user_id', true), '')::uuid"
    ).fetchone()[0]


def _check_reuse(conninfo: str):
    """Force successive callers to share exactly one backend."""
    with make_pool(conninfo, max_size=1, timeout=10) as pool:
        with pool.connection() as conn:
            pid = conn.info.backend_pid
            assert conn.execute("SELECT current_user").fetchone() == ("shicai_app",)
            assert _identity(conn) is None
        for abort in (False, True):
            user_id = uuid4()
            try:
                with account_transaction(pool, user_id) as conn:
                    assert conn.info.backend_pid == pid and _identity(conn) == user_id
                    if abort:
                        conn.execute("SELECT 1 / 0")
            except DivisionByZero:
                assert abort
            else:
                assert not abort
            with pool.connection() as conn:
                assert conn.info.backend_pid == pid and _identity(conn) is None


def probe(conninfo: str) -> dict:
    """Return only aggregate observations. All operations use the app login."""
    _check_reuse(conninfo)
    release = Event()

    def work():
        user_id = uuid4()
        start = perf_counter()
        with account_transaction(pool, user_id) as conn:
            checkout_ms = (perf_counter() - start) * 1000
            if not release.wait(10):
                raise TimeoutError("等待并发测试放行超时")
            assert _identity(conn) == user_id
            return conn.info.backend_pid, checkout_ms

    with make_pool(conninfo, max_size=2, max_waiting=2, timeout=10) as pool:
        # Warm both slots and test a short checkout deadline with no free slot.
        with pool.connection() as a, pool.connection() as b:
            backends = {a.info.backend_pid, b.info.backend_pid}
            assert len(backends) == 2
            start = perf_counter()
            try:
                with pool.connection(timeout=0.05):
                    raise AssertionError("连接池超出上限")
            except PoolTimeout:
                timeout_ms = (perf_counter() - start) * 1000

        start = perf_counter()
        with ThreadPoolExecutor(max_workers=4) as executor:
            futures = [executor.submit(work) for _ in range(4)]
            try:
                # Keep the first pair checked out until both waiters are queued.
                while pool.get_stats()["requests_waiting"] != 2:
                    if perf_counter() - start > 5:
                        raise TimeoutError("未观察到两个并发等待请求")
                    sleep(0.005)
                try:
                    with pool.connection(timeout=0.5):
                        raise AssertionError("连接池等待队列超出上限")
                except TooManyRequests:
                    pass
            finally:
                release.set()
            results = [future.result() for future in futures]
        elapsed_ms = (perf_counter() - start) * 1000
        assert {pid for pid, _ in results} == backends
        assert pool.get_stats()["requests_waiting"] == 0
        with pool.connection() as a, pool.connection() as b:
            assert _identity(a) is None and _identity(b) is None
        return {
            "backend_count": len(backends), "parallel_completed": len(results),
            "queued": 2, "queue_rejections": 1, "timeouts": 1,
            "identity_cleared_on_commit_and_rollback": True,
            "max_checkout_ms": round(max(ms for _, ms in results), 2),
            "parallel_ms": round(elapsed_ms, 2), "timeout_ms": round(timeout_ms, 2),
        }
