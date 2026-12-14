"""Per-account picks and cutoff history. Only a verified session supplies user_id."""

from __future__ import annotations

import hmac
import json
import re
from contextlib import contextmanager
from datetime import datetime
from typing import TYPE_CHECKING, get_args
from uuid import UUID, uuid4, uuid5

from .db_pool import account_transaction, make_pool
from .models import PickOrigin

if TYPE_CHECKING:
    from psycopg import Connection
    from psycopg_pool import ConnectionPool


class SheetError(Exception):
    def __init__(self, code: str):
        self.code = code
        super().__init__(code)


def primary_draft(user_id: UUID, code: str) -> UUID:
    # A stable slot serializes simultaneous first saves. Future imports can use
    # other IDs for the same issue without replacing this draft.
    return uuid5(user_id, "draft:" + code)


def begin_write(conn: Connection, user_id: UUID, request_id: UUID, mac: bytes) -> tuple[int, datetime | None]:
    """Return the next locked revision, or the revision and timestamp of a retry."""
    account = conn.execute("SELECT sync_version FROM shicai.app_user WHERE id=%s FOR UPDATE",
                           (user_id,)).fetchone()
    if not account:
        raise SheetError("SHEET_UNAVAILABLE")
    receipt = conn.execute("""
        SELECT payload_mac, revision, accepted_at FROM shicai.write_receipt
        WHERE user_id=%s AND request_id=%s
    """, (user_id, request_id)).fetchone()
    if receipt:
        if not hmac.compare_digest(receipt[0], mac):
            raise SheetError("REQUEST_REUSED")
        return receipt[1], receipt[2]
    if account[0] >= 2**53 - 1:
        raise SheetError("SHEET_UNAVAILABLE")
    return account[0] + 1, None


def record_changes(conn: Connection, user_id: UUID, revision: int, events: list[tuple[str, str, bool]]) -> None:
    # All entities affected by one operation share a revision and a receipt.
    conn.execute("UPDATE shicai.app_user SET sync_version=%s WHERE id=%s", (revision, user_id))
    with conn.cursor() as cursor:
        cursor.executemany("""
            INSERT INTO shicai.change_log(user_id, revision, entity, entity_key, removed)
            VALUES (%s, %s, %s, %s, %s)
        """, [(user_id, revision, entity, key, removed) for entity, key, removed in events])


def finish_write(conn: Connection, user_id: UUID, request_id: UUID, mac: bytes,
                 revision: int, accepted_at: datetime, events: list[tuple[str, str, bool]]) -> None:
    record_changes(conn, user_id, revision, events)
    entity, key, _ = events[0]
    conn.execute("""
        INSERT INTO shicai.write_receipt(user_id, request_id, payload_mac, entity,
                                         entity_key, revision, accepted_at)
        VALUES (%s, %s, %s, %s, %s, %s, %s)
    """, (user_id, request_id, mac, entity, key, revision, accepted_at))


def _validate(action, request_id, base_version, pick_id, reds, blue, origin):
    if (not isinstance(request_id, UUID) or type(base_version) is not int or not 0 <= base_version < 2**53
            or action not in ("add", "edit", "remove")
            or (action == "add" and pick_id is not None)
            or (action != "add" and not isinstance(pick_id, UUID))):
        raise SheetError("INVALID_PICK")
    if action == "remove":
        if any(field is not None for field in (reds, blue, origin)):
            raise SheetError("INVALID_PICK")
    elif (not isinstance(reds, list) or len(reds) != 6
          or not all(type(n) is int and 1 <= n <= 33 for n in reds) or reds != sorted(set(reds))
          or type(blue) is not int or not 1 <= blue <= 16 or origin not in get_args(PickOrigin)):
        raise SheetError("INVALID_PICK")


def _read(conn: Connection, user_id: UUID, code: str) -> dict:
    # A single snapshot keeps the version, cutoff and picks consistent even during edits.
    rows = conn.execute("""
        SELECT i.draw_date, coalesce(s.version, 0),
               s.history_deleted_at IS NOT NULL OR NOT shicai.can_confirm(i, statement_timestamp()),
               p.id, p.reds::integer[], p.blue::smallint, p.origin
        FROM shicai.issue i
        LEFT JOIN shicai.sheet s ON s.code=i.code AND s.user_id=%s
        LEFT JOIN shicai.pick p ON p.code=s.code AND p.user_id=s.user_id AND s.history_deleted_at IS NULL
        WHERE i.code=%s ORDER BY p.position
    """, (user_id, code)).fetchall()
    if not rows:
        raise SheetError("SCHEDULE_UNKNOWN")
    draw_date, version, closed = rows[0][:3]
    picks = [dict(id=row[3], reds=row[4], blue=row[5], origin=row[6]) for row in rows if row[3] is not None]
    return dict(code=code, draw_date=draw_date, version=version, closed=closed, picks=picks)


def _prepare(conn: Connection, user_id, code, base_version, pick_id, reds, blue):
    issue = conn.execute("SELECT schedule_state, sealed_at FROM shicai.lock_issue(%s)", (code,)).fetchone()
    if not issue or (issue[0] != "verified" and issue[1] is None):
        raise SheetError("SCHEDULE_UNKNOWN")
    sheet = conn.execute("""
        SELECT version, history_deleted_at FROM shicai.sheet WHERE user_id=%s AND code=%s FOR UPDATE
    """, (user_id, code)).fetchone()
    if sheet and sheet[1] is not None:
        raise SheetError("ISSUE_CLOSED")
    if base_version != (sheet[0] if sheet else 0):
        raise SheetError("VERSION_CONFLICT")
    if base_version == 2**53 - 1:
        raise SheetError("SHEET_UNAVAILABLE")
    picks = conn.execute("""
        SELECT id, position, reds::integer[], blue::smallint FROM shicai.pick
        WHERE user_id=%s AND code=%s ORDER BY position FOR UPDATE
    """, (user_id, code)).fetchall()
    if pick_id is not None and not any(row[0] == pick_id for row in picks):
        raise SheetError("PICK_NOT_FOUND")
    if any(row[0] != pick_id and row[2:] == (reds, blue) for row in picks):
        raise SheetError("DUPLICATE_PICK")
    return picks[-1][1] + 1 if picks else 1


def _accept(conn: Connection, user_id, code):
    # All row locks have been acquired. Use the same instant for the eligibility
    # check, the pick and the receipt, even if a lock wait crossed the cutoff.
    row = conn.execute("""
        WITH stamp AS MATERIALIZED (SELECT clock_timestamp() AS accepted_at)
        INSERT INTO shicai.sheet AS s (user_id, code)
        SELECT %s, i.code FROM shicai.issue i, stamp
        WHERE i.code=%s AND shicai.can_confirm(i, stamp.accepted_at)
        ON CONFLICT (user_id, code) DO UPDATE SET version=s.version+1
        RETURNING (SELECT accepted_at FROM stamp)
    """, (user_id, code)).fetchone()
    if row is None:
        raise SheetError("ISSUE_CLOSED")
    return row[0]


def _lock_history(conn: Connection, user_id: UUID, code: str, base_version: int) -> None:
    # A suspended or future issue is also read-only, but isn't history.
    # Match the history list while holding a shared lock on the schedule.
    issue = conn.execute("""
        SELECT schedule_state, sealed_at, cutoff_at <= clock_timestamp() FROM shicai.lock_issue(%s)
    """, (code,)).fetchone()
    if not issue or (issue[0] != "verified" and issue[1] is None):
        raise SheetError("SCHEDULE_UNKNOWN")
    if issue[1] is None and not issue[2]:
        raise SheetError("ISSUE_OPEN")
    sheet = conn.execute("""
        SELECT version FROM shicai.sheet s
        WHERE user_id=%s AND code=%s AND history_deleted_at IS NULL AND EXISTS (
            SELECT FROM shicai.pick p WHERE p.user_id=s.user_id AND p.code=s.code
        ) FOR UPDATE
    """, (user_id, code)).fetchone()
    if not sheet:
        raise SheetError("HISTORY_NOT_FOUND")
    if sheet[0] != base_version:
        raise SheetError("VERSION_CONFLICT")
    if base_version == 2**53 - 1:
        raise SheetError("SHEET_UNAVAILABLE")


def _delete_analysis(conn: Connection, user_id: UUID, code: str, analysis_version: int) -> None:
    # Match the analysis version the user saw, including an earlier erasure.
    # No chart snapshot or individual mark has to be loaded for this check.
    row = conn.execute("""
        SELECT version FROM shicai.analysis WHERE user_id=%s AND target=%s FOR UPDATE
    """, (user_id, code)).fetchone()
    version = row[0] if row else conn.execute("""
        SELECT coalesce(max(revision), 0) FROM shicai.change_log
        WHERE user_id=%s AND entity='analysis' AND entity_key=%s AND removed
    """, (user_id, code)).fetchone()[0]
    if analysis_version != version:
        raise SheetError("VERSION_CONFLICT")
    # The FK cascades only to marks of this account and this analysis target.
    if row:
        conn.execute("DELETE FROM shicai.analysis WHERE user_id=%s AND target=%s", (user_id, code))


class SheetStore:
    def __init__(self, dsn: str, secret: bytes):
        if not isinstance(secret, bytes) or len(secret) < 32:
            raise ValueError("号码单密钥至少需要 32 字节")
        self._secret = secret
        try:
            import psycopg
        except ImportError:
            raise SheetError("SHEET_UNAVAILABLE") from None
        try:
            psycopg.conninfo.conninfo_to_dict(dsn)
            self._pool = make_pool(dsn)
            self._pool.open()
        except (ImportError, ValueError, psycopg.Error):
            raise SheetError("SHEET_UNAVAILABLE") from None

    def close(self) -> None:
        self._pool.close()

    @property
    def pool(self) -> ConnectionPool:
        """The account ledger shares this bounded application-role pool."""
        return self._pool

    def payload_mac(self, scope: bytes, fields: list) -> bytes:
        payload = json.dumps(fields, sort_keys=True, separators=(",", ":")).encode()
        return hmac.digest(self._secret, scope + b"\0" + payload, "sha256")

    @contextmanager
    def _transaction(self, user_id):
        import psycopg

        try:
            with account_transaction(self._pool, user_id) as conn:
                conn.execute("SET LOCAL search_path = pg_catalog, shicai")
                conn.execute("SET LOCAL statement_timeout = '5s'")
                if conn.execute("SELECT session_user, current_user").fetchone() != ("shicai_app", "shicai_app"):
                    raise SheetError("SHEET_UNAVAILABLE")
                yield conn
        except psycopg.Error:
            raise SheetError("SHEET_UNAVAILABLE") from None

    def get(self, user_id: UUID, code: str) -> dict:
        with self._transaction(user_id) as conn:
            return _read(conn, user_id, code)

    def history(self, user_id: UUID, before: str | None = None, limit: int = 20) -> dict:
        if type(limit) is not int or not 1 <= limit <= 100:
            raise SheetError("INVALID_PICK")
        with self._transaction(user_id) as conn:
            cursor = None
            if before is not None:
                row = conn.execute("SELECT sort_key FROM shicai.issue WHERE code=%s", (before,)).fetchone()
                if not row:
                    raise SheetError("SCHEDULE_UNKNOWN")
                cursor = row[0]
            rows = conn.execute("""
                SELECT s.code, i.draw_date, count(*)
                FROM shicai.sheet s JOIN shicai.issue i ON i.code=s.code
                JOIN shicai.pick p ON p.user_id=s.user_id AND p.code=s.code
                WHERE s.user_id=%s AND s.history_deleted_at IS NULL
                  AND (i.sealed_at IS NOT NULL OR
                       (i.schedule_state='verified' AND i.cutoff_at <= statement_timestamp()))
                  AND (%s::bigint IS NULL OR i.sort_key < %s)
                GROUP BY i.sort_key, s.code, i.draw_date ORDER BY i.sort_key DESC LIMIT %s
            """, (user_id, cursor, cursor, limit + 1)).fetchall()
            items = [dict(code=code, draw_date=day, count=n) for code, day, n in rows[:limit]]
            return dict(items=items, next_before=items[-1]["code"] if len(rows) > limit else None)

    def delete_history(self, user_id: UUID, code: str, *, request_id: UUID, base_version: int,
                       delete_analysis: bool, analysis_version: int) -> dict:
        if (not isinstance(request_id, UUID) or not isinstance(code, str) or not re.fullmatch("[0-9]+", code)
                or type(base_version) is not int or not 0 < base_version < 2**53
                or type(delete_analysis) is not bool or type(analysis_version) is not int
                or not 0 <= analysis_version < 2**53):
            raise SheetError("INVALID_HISTORY")
        mac = self.payload_mac(b"delete-history", [str(user_id), code, base_version,
                                                   delete_analysis, analysis_version])
        with self._transaction(user_id) as conn:
            revision, receipt = begin_write(conn, user_id, request_id, mac)
            if not receipt:
                _lock_history(conn, user_id, code, base_version)
                events = [("sheet", code, True)]
                if delete_analysis:
                    _delete_analysis(conn, user_id, code, analysis_version)
                    events.append(("analysis", code, True))
                deleted = conn.execute("DELETE FROM shicai.pick WHERE user_id=%s AND code=%s", (user_id, code))
                if not deleted.rowcount:
                    raise SheetError("HISTORY_NOT_FOUND")
                stamp = conn.execute("""
                    UPDATE shicai.sheet SET version=version+1, history_deleted_at=clock_timestamp()
                    WHERE user_id=%s AND code=%s RETURNING history_deleted_at
                """, (user_id, code)).fetchone()[0]
                finish_write(conn, user_id, request_id, mac, revision, stamp, events)
            return dict(operation_id=request_id, code=code, revision=revision, replayed=receipt is not None,
                        delete_analysis=delete_analysis)

    def write(self, user_id: UUID, code: str, *, action: str, request_id: UUID, base_version: int,
              pick_id: UUID | None = None, reds: list[int] | None = None, blue: int | None = None,
              origin: str | None = None, draft_version: int | None = None) -> dict:
        _validate(action, request_id, base_version, pick_id, reds, blue, origin)
        fields = [str(user_id), code, action, base_version, str(pick_id), reds, blue, origin]
        # Preserve existing receipt digests for confirmations without a draft.
        if draft_version is not None:
            if action != "add" or type(draft_version) is not int or not 0 < draft_version < 2**53:
                raise SheetError("INVALID_PICK")
            fields.append(draft_version)
        mac = self.payload_mac(b"sheet", fields)
        with self._transaction(user_id) as conn:
            revision, receipt = begin_write(conn, user_id, request_id, mac)
            if receipt:
                return dict(sheet=_read(conn, user_id, code), accepted_at=receipt, revision=revision,
                            replayed=True)

            position = _prepare(conn, user_id, code, base_version, pick_id, reds, blue)
            events = [("sheet", code, False)]
            if draft_version is not None:
                # Delete before sampling the cutoff so any wait on the draft
                # row also counts. A failed confirmation rolls this back.
                consumed = conn.execute("""
                    DELETE FROM shicai.draft WHERE user_id=%s AND id=%s AND code=%s AND version=%s
                        AND reds=%s::integer[] AND blue=%s AND origin=%s
                    RETURNING id
                """, (user_id, primary_draft(user_id, code), code, draft_version, reds, blue, origin)).fetchone()
                if not consumed:
                    raise SheetError("DRAFT_CONFLICT")
                events.append(("draft", code, True))
            accepted = _accept(conn, user_id, code)
            if action == "add":
                conn.execute("""
                    INSERT INTO shicai.pick(user_id, code, id, position, reds, blue, origin, accepted_at)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
                """, (user_id, code, uuid4(), position, reds, blue, origin, accepted))
            elif action == "edit":
                conn.execute("""
                    UPDATE shicai.pick SET reds=%s, blue=%s, origin=%s, accepted_at=%s
                    WHERE user_id=%s AND code=%s AND id=%s
                """, (reds, blue, origin, accepted, user_id, code, pick_id))
            else:
                conn.execute("DELETE FROM shicai.pick WHERE user_id=%s AND code=%s AND id=%s",
                             (user_id, code, pick_id))
            finish_write(conn, user_id, request_id, mac, revision, accepted, events)
            return dict(sheet=_read(conn, user_id, code), accepted_at=accepted, revision=revision, replayed=False)
