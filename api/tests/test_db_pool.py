from unittest.mock import MagicMock
from uuid import uuid4

import pytest

from app.db_pool import account_transaction, make_pool


@pytest.mark.parametrize("settings", [
    {"conninfo": " "}, {"max_size": 0}, {"max_waiting": 0}, {"max_waiting": -1},
    {"max_size": True}, {"max_waiting": 2.5}, {"timeout": 0}, {"timeout": float("inf")},
    {"timeout": float("nan")}, {"timeout": True},
])
def test_pool_rejects_missing_connection_or_unbounded_limits(settings):
    with pytest.raises(ValueError):
        make_pool(**{"conninfo": "dbname=unopened", **settings})


def test_pool_stays_closed_until_opened():
    pytest.importorskip("psycopg_pool")
    pool = make_pool("dbname=unopened", max_size=3, max_waiting=5, timeout=1.5)
    assert pool.closed
    assert (pool.min_size, pool.max_size, pool.max_waiting, pool.timeout) == (0, 3, 5, 1.5)
    assert pool.get_stats()["pool_size"] == 0


def test_account_transaction_requires_validated_uuid_before_checkout():
    pool = MagicMock()
    with pytest.raises(TypeError), account_transaction(pool, str(uuid4())):
        pytest.fail("unvalidated identity accepted")
    pool.connection.assert_not_called()


def test_account_identity_is_set_inside_transaction_and_exceptions_propagate():
    pool = MagicMock()
    checkout = pool.connection.return_value
    conn = checkout.__enter__.return_value
    transaction = conn.transaction.return_value
    user_id = uuid4()
    with pytest.raises(RuntimeError, match="abort"), account_transaction(pool, user_id) as active:
        assert active is conn
        transaction.__enter__.assert_called_once()
        conn.execute.assert_called_once_with(
            "SELECT pg_catalog.set_config('shicai.user_id', %s, true)", (str(user_id),)
        )
        raise RuntimeError("abort")
    assert transaction.__exit__.call_args.args[0] is RuntimeError
    assert checkout.__exit__.call_args.args[0] is RuntimeError
