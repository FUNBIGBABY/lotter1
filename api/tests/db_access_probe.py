"""Run the same permission checks before and after restoring the database."""

from concurrent.futures import ThreadPoolExecutor
from time import monotonic, sleep
from uuid import UUID

from psycopg import errors

from app.db_pool import account_transaction, make_pool
from tests.native_postgres import Cluster

USERS = (UUID(int=1), UUID(int=2))
PRIVATE = ("sheet", "pick", "draft", "favorite", "analysis", "mark",
           "change_log", "write_receipt", "import_receipt")


def seed(cluster: Cluster) -> None:
    """Use runtime roles for every write. All addresses, times and numbers are synthetic."""
    with cluster.connect("shicai_sync") as sync, sync.transaction():
        sync.execute("""
            SET LOCAL search_path = shicai, pg_catalog;
            INSERT INTO publication(revision, published_at) VALUES (1, now());
            INSERT INTO issue(code, sort_key, previous_code, draw_date, sealed_at)
              SELECT n::text, n, CASE WHEN n > 1 THEN (n-1)::text END,
                     DATE '2020-01-01' + n, TIMESTAMPTZ '2021-01-01 00:00:00+08'
              FROM generate_series(1, 100) n;
            INSERT INTO draw_revision(code, version, reds, blue, checked_at, source_ref)
              SELECT code, 1, ARRAY[1,3,5,15,21,22], 8, '2021-01-02 00:00:00+08', 'fixture'
              FROM issue;
            UPDATE issue SET active_version=1, result_state='verified';
            INSERT INTO issue(code, sort_key, previous_code, draw_date, schedule_state,
                              selection_from, cutoff_at, schedule_source, schedule_checked_at)
              VALUES ('101',101,'100',current_date + 1,'verified',now() - interval '1 day',
                      now() + interval '1 day','fixture',now());
        """)
    with cluster.connect("shicai_auth") as auth, auth.transaction():
        for user in USERS:
            email = f"account{user.int}@example.invalid"
            auth.execute("INSERT INTO shicai.app_user(id,email_key) VALUES (%s,%s)", (user, email))
            auth.execute("""
                INSERT INTO shicai.auth_challenge(id,email_key,code_mac,issued_at,expires_at)
                VALUES (%s,%s,%s,now(),now() + interval '5 minutes')
            """, (user, email, user.bytes))
            auth.execute("""
                INSERT INTO shicai.auth_session(token_hash,user_id,issued_at,expires_at)
                VALUES (%s,%s,now(),now() + interval '1 day')
            """, (user.bytes, user))
    with make_pool(cluster.dsn("shicai_app"), max_size=1) as pool:
        for user in USERS:
            with account_transaction(pool, user) as conn:
                conn.execute("""
                    SET LOCAL search_path = shicai, pg_catalog;
                    UPDATE app_user SET sync_version=1;
                    INSERT INTO sheet(user_id,code) SELECT id,'101' FROM app_user;
                    INSERT INTO pick(user_id,code,id,position,reds,blue,origin,accepted_at)
                      SELECT id,'101',id,1,ARRAY[1,5,8,15,23,30],8,'manual',now() FROM app_user;
                    INSERT INTO draft(user_id,id,code,reds,origin,updated_at)
                      SELECT id,id,'101',ARRAY[8,16],'manual',now() FROM app_user;
                    INSERT INTO favorite(user_id,id,label,reds,blue,updated_at)
                      SELECT id,id,'fixture',ARRAY[1,5,8,15,23,30],8,now() FROM app_user;
                    INSERT INTO analysis(user_id,target,range_start,range_end,view_mode,updated_at)
                      SELECT id,'101','91','100','lines',now() FROM app_user;
                    INSERT INTO mark(user_id,target,id,kind,a_issue,a_color,a_num)
                      SELECT id,'101',id,'circle','92','red',8 FROM app_user;
                    INSERT INTO change_log SELECT id,1,'sheet','101',false FROM app_user;
                    INSERT INTO write_receipt SELECT id,id,'x','sheet','101',1,now() FROM app_user;
                    INSERT INTO import_receipt SELECT id,id,'mark',id,'x',id,now() FROM app_user;
                """)


def denied(conn, query, params=None):
    try:
        with conn.transaction(force_rollback=True):
            conn.execute(query, params)
    except errors.InsufficientPrivilege:
        return
    raise AssertionError(f"Unintended access granted: {query}")


def permissions(cluster: Cluster, db: str) -> None:
    with cluster.connect("shicai_reader", db) as reader:
        assert reader.execute("SELECT count(*) FROM shicai.draw_revision").fetchone() == (100,)
        denied(reader, "UPDATE shicai.issue SET sealed_at=now()")
        denied(reader, "SELECT * FROM shicai.app_user")
        denied(reader, "SELECT * FROM shicai.lock_issue('101')")
        denied(reader, "CREATE TABLE shicai.accidental(id int)")
    with cluster.connect("shicai_sync", db) as sync:
        denied(sync, "SELECT * FROM shicai.pick")
        denied(sync, "UPDATE shicai.draw_revision SET blue=1")
        denied(sync, "DELETE FROM shicai.issue")
    with cluster.connect("shicai_auth", db) as auth:
        assert auth.execute("SELECT count(email_key) FROM shicai.app_user").fetchone() == (2,)
        denied(auth, "SELECT * FROM shicai.sheet")
        denied(auth, "UPDATE shicai.app_user SET sync_version=3")
    with make_pool(cluster.dsn("shicai_app", db), max_size=1) as pool:
        for user in USERS:
            with account_transaction(pool, user) as conn:
                assert conn.execute("SELECT id FROM shicai.app_user").fetchall() == [(user,)]
                for table in PRIVATE:
                    assert conn.execute(f"SELECT user_id FROM shicai.{table}").fetchall() == [(user,)]
                other = USERS[1] if user == USERS[0] else USERS[0]
                assert conn.execute("UPDATE shicai.draft SET version=2 WHERE user_id=%s", (other,)).rowcount == 0
                assert conn.execute("DELETE FROM shicai.pick WHERE user_id=%s", (other,)).rowcount == 0
                denied(conn, "INSERT INTO shicai.sheet(user_id,code) VALUES (%s,'100')", (other,))
                denied(conn, "UPDATE shicai.favorite SET user_id=%s, id=%s", (other, UUID(int=8)))
                denied(conn, "SELECT email_key FROM shicai.app_user")
                denied(conn, "SELECT * FROM shicai.auth_session")
                denied(conn, "UPDATE shicai.issue SET active_version=NULL")
                denied(conn, "DELETE FROM shicai.import_receipt")
                denied(conn, "TRUNCATE shicai.mark")
            with pool.connection() as conn:
                assert conn.execute("SELECT id FROM shicai.app_user").fetchall() == []
                assert conn.execute("SELECT * FROM shicai.pick").fetchall() == []


def lock_boundary(cluster: Cluster) -> None:
    """Two real sessions. A request which waited past cutoff must recheck time."""
    with (cluster.connect("shicai_app") as app, cluster.connect("shicai_sync") as sync,
          ThreadPoolExecutor(max_workers=1) as workers):
        with app.transaction():
            assert app.execute("SELECT shicai.can_confirm(i,clock_timestamp()) "
                               "FROM shicai.lock_issue('101') i").fetchone() == (True,)
            try:
                sync.execute("SELECT code FROM shicai.issue WHERE code='101' FOR UPDATE NOWAIT")
            except errors.LockNotAvailable:
                pass
            else:
                raise AssertionError("The app share lock did not block an issue update")

        def wait_for_lock():
            with app.transaction():
                assert app.execute("SELECT code FROM shicai.lock_issue('101')").fetchone() == ("101",)
                return app.execute("SELECT shicai.can_confirm(i,clock_timestamp()) "
                                   "FROM shicai.issue i WHERE code='101'").fetchone()

        with sync.transaction():
            sync.execute("SELECT code FROM shicai.issue WHERE code='101' FOR UPDATE")
            future = workers.submit(wait_for_lock)
            deadline = monotonic() + 4
            while not sync.execute("SELECT pg_backend_pid() = ANY(pg_blocking_pids(%s))",
                                   (app.info.backend_pid,)).fetchone()[0]:
                if monotonic() > deadline:
                    raise TimeoutError("The account connection did not queue on the locked issue")
                sleep(0.01)
            sync.execute("UPDATE shicai.issue SET cutoff_at=clock_timestamp() + interval '50 ms' "
                         "WHERE code='101'")
            sync.execute("SELECT pg_sleep(0.08)")
        assert future.result(timeout=5) == (False,)
