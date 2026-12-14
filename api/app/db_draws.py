"""Relational draw history. The caller owns the transaction, role and publication lock."""

from __future__ import annotations

from datetime import datetime
from typing import TYPE_CHECKING

from .models import BEIJING, Record, Snapshot

if TYPE_CHECKING:
    from psycopg import Connection


def _local_times(row: dict) -> dict:
    # timestamptz represents the instant, not the offset in the original file.
    return {key: value.astimezone(BEIJING) if isinstance(value, datetime) and value.tzinfo else value
            for key, value in row.items()}


def read_snapshot(conn: Connection) -> Snapshot | None:
    """Read in a repeatable-read transaction or under the writer's exclusive lock."""
    from psycopg.rows import dict_row

    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute("SELECT revision AS generation, published_at FROM shicai.publication")
        publication = cur.fetchone()
        cur.execute("""
            SELECT code, sort_key, previous_code, draw_date, selection_from, cutoff_at,
                   schedule_state, schedule_source, schedule_checked_at, sealed_at,
                   result_state, active_version, result_observed_at, review_reason
            FROM shicai.issue ORDER BY sort_key
        """)
        issues = {}
        for row in cur:
            if row["code"] in issues:
                raise ValueError("数据库期号重复")
            issues[row["code"]] = dict(_local_times(row), revisions=[])
        # Include superseded and disputed versions. An inner join on active_version
        # would hide damaged histories, and would drop all pending issues.
        cur.execute("""
            SELECT code, version, reds::integer[] AS reds, blue::smallint AS blue,
                   source_ref, source_digest, checked_at, reason
            FROM shicai.draw_revision ORDER BY code, version
        """)
        for row in cur:
            issue = issues.get(row.pop("code"))
            if issue is None:
                raise ValueError("数据库存在无对应期次的开奖版本")
            issue["revisions"].append(_local_times(row))

    if publication is None:
        if issues:
            raise ValueError("数据库有期次但缺少发布记录")
        return None
    return Snapshot.model_validate(dict(schema_version=1, issues=list(issues.values()),
                                        **_local_times(publication)))


def _schedule(issue: Record) -> tuple:
    return (issue.schedule_state, issue.selection_from, issue.cutoff_at,
            issue.schedule_source, issue.schedule_checked_at)


def _result(issue: Record | None) -> tuple:
    if issue is None:
        return ("pending", None, None, None)  # INSERT defaults before activation
    return (issue.result_state, issue.active_version, issue.result_observed_at, issue.review_reason)


def _check_update(old: Record, new: Record) -> None:
    if (old.sort_key, old.draw_date) != (new.sort_key, new.draw_date):
        raise ValueError("不能改写已发布期次的排序或开奖日期")
    if old.previous_code is not None and old.previous_code != new.previous_code:
        raise ValueError("不能改写已知前驱")
    if old.sealed_at is not None and (new.sealed_at != old.sealed_at or _schedule(old) != _schedule(new)):
        raise ValueError("不能改写已封存期次的时间或安排")
    if _schedule(old) != _schedule(new):
        if old.schedule_checked_at and (not new.schedule_checked_at
                                        or new.schedule_checked_at <= old.schedule_checked_at):
            raise ValueError("不能用过期安排更新期次")
        if old.schedule_state == "verified" and new.schedule_checked_at >= old.cutoff_at:
            raise ValueError("不能用截止后核实的安排改写期次")
    if old.result_observed_at is not None:
        if new.result_observed_at is None or new.result_observed_at < old.result_observed_at:
            raise ValueError("结果采集时间不能倒退")
    if old.result_state != "pending" and new.result_state == "pending":
        raise ValueError("已核验或待复核的期次不能退回待开奖")
    if new.revisions[:len(old.revisions)] != old.revisions:
        raise ValueError("不能改写或移除已发布的开奖版本")


def write_snapshot(conn: Connection, snapshot: Snapshot, *, allow_gap: bool = False) -> bool:
    """Install a complete publication, returning False only on an exact replay.

    Call under the exclusive writer lock. Roll back on any exception, including
    a failed readback. Only a file catch-up can skip intermediate generations.
    """
    from psycopg.pq import TransactionStatus

    if conn.info.transaction_status != TransactionStatus.INTRANS:
        raise ValueError("导入快照需要显式事务")
    # Records and their revision lists may have been edited since validation.
    snapshot = Snapshot.model_validate(snapshot.model_dump())
    current = read_snapshot(conn)
    if current == snapshot:
        return False
    previous = {}
    if current:
        if snapshot.generation <= current.generation or snapshot.published_at < current.published_at:
            raise ValueError("发布版本或发布时间过期")
        if not allow_gap and snapshot.generation != current.generation + 1:
            raise ValueError("发布版本必须紧跟当前版本")
        previous = {issue.code: issue for issue in current.issues}
        if previous.keys() - {issue.code for issue in snapshot.issues}:
            raise ValueError("快照不能移除已发布期次")

    release_windows, inserts, updates, revisions, results = [], [], [], [], []
    for issue in snapshot.issues:
        old = previous.get(issue.code)
        if old == issue:
            continue
        fields = issue.model_dump(exclude={"revisions"})
        if old is None:
            inserts.append(fields)
        else:
            _check_update(old, issue)
            if old.schedule_state == "verified" and (
                issue.schedule_state != "verified" or old.selection_from != issue.selection_from
                or old.cutoff_at != issue.cutoff_at
            ):
                release_windows.append(fields)
            if (_schedule(old) != _schedule(issue) or old.sealed_at != issue.sealed_at
                    or old.previous_code != issue.previous_code):
                updates.append(fields)
        start = len(old.revisions) if old else 0
        for revision in issue.revisions[start:]:
            revisions.append(dict(code=issue.code, **revision.model_dump()))
        if _result(old) != _result(issue):
            results.append(fields)

    with conn.cursor() as cur:
        # Adjacent windows may move together. Release only changing windows
        # before reassigning them, since the exclusion constraint is immediate.
        cur.executemany("UPDATE shicai.issue SET schedule_state='pending' WHERE code=%(code)s",
                        release_windows)
        cur.executemany("""
            INSERT INTO shicai.issue
                (code, sort_key, previous_code, draw_date, selection_from, cutoff_at,
                 schedule_state, schedule_source, schedule_checked_at, sealed_at)
            VALUES (%(code)s, %(sort_key)s, %(previous_code)s, %(draw_date)s, %(selection_from)s,
                    %(cutoff_at)s, %(schedule_state)s, %(schedule_source)s, %(schedule_checked_at)s,
                    %(sealed_at)s)
        """, inserts)
        cur.executemany("""
            UPDATE shicai.issue SET previous_code=%(previous_code)s, selection_from=%(selection_from)s,
                cutoff_at=%(cutoff_at)s, schedule_state=%(schedule_state)s, schedule_source=%(schedule_source)s,
                schedule_checked_at=%(schedule_checked_at)s, sealed_at=%(sealed_at)s
            WHERE code=%(code)s
        """, updates)
        cur.executemany("""
            INSERT INTO shicai.draw_revision
                (code, version, reds, blue, source_ref, source_digest, checked_at, reason)
            VALUES (%(code)s, %(version)s, %(reds)s, %(blue)s, %(source_ref)s, %(source_digest)s,
                    %(checked_at)s, %(reason)s)
        """, revisions)
        cur.executemany("""
            UPDATE shicai.issue SET active_version=%(active_version)s, result_state=%(result_state)s,
                result_observed_at=%(result_observed_at)s, review_reason=%(review_reason)s
            WHERE code=%(code)s
        """, results)
        publication = (snapshot.generation, snapshot.published_at)
        if current is None:
            cur.execute("INSERT INTO shicai.publication (revision, published_at) VALUES (%s, %s)", publication)
        else:
            cur.execute("UPDATE shicai.publication SET revision=%s, published_at=%s WHERE singleton", publication)
    if read_snapshot(conn) != snapshot:
        raise ValueError("数据库回读与待发布快照不一致")
    return True
