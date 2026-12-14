"""Account changes. The user row serializes updates to every private entity."""

from __future__ import annotations

import re
from typing import TYPE_CHECKING
from uuid import UUID

from .sheet_store import SheetError, SheetStore, begin_write, finish_write, primary_draft
from .sync_models import SyncAnalysis, SyncDraft, SyncFavorite

if TYPE_CHECKING:
    from psycopg import Connection

INPUTS = {"draft": SyncDraft, "favorite": SyncFavorite, "analysis": SyncAnalysis}
Key = tuple[str, str]


def _read(conn: Connection, user_id: UUID, wanted: set[Key] | None = None) -> dict[Key, dict]:
    """Fetch a complete snapshot or the latest states of a batch of pointers.

    The caller holds a shared or exclusive lock on the account for the entire
    read. Read live rows independently of the log so a reset also sees objects
    last modified before the retained change window.
    """
    result = {}

    def keys(entity):
        return None if wanted is None else [key for kind, key in wanted if kind == entity]

    def put(entity, key, version, value, removed=False):
        result[entity, key] = dict(entity=entity, key=key, version=version, value=value, removed=removed)

    if (codes := keys("sheet")) != []:
        for code, version, deleted in conn.execute("""
            SELECT code, version, history_deleted_at IS NOT NULL FROM shicai.sheet
            WHERE user_id=%s AND (%s::text[] IS NULL OR code=ANY(%s::text[]))
        """, (user_id, codes, codes)):
            put("sheet", code, version, None, deleted)

    if (draft_keys := keys("draft")) != []:
        # Only the main slot has a bare issue number. A copy has its own
        # change-log pointer and must not leak into a page for the main slot.
        ids = None if draft_keys is None else [
            UUID(key.split(":", 1)[1]) if ":" in key else primary_draft(user_id, key)
            for key in draft_keys
        ]
        for item, code, version, origin, reds, blue, rules in conn.execute("""
            SELECT id, code, version, origin, reds, blue::smallint, rules FROM shicai.draft
            WHERE user_id=%s AND (%s::uuid[] IS NULL OR id=ANY(%s::uuid[]))
        """, (user_id, ids, ids)):
            key = code if item == primary_draft(user_id, code) else f"{code}:{item}"
            put("draft", key, version, dict(origin=origin, pick=dict(reds=reds, blue=blue), **rules))

    if (ids := keys("favorite")) != []:
        for item, version, name, reds, blue in conn.execute("""
            SELECT id, version, label, reds::integer[], blue::smallint FROM shicai.favorite
            WHERE user_id=%s AND (%s::uuid[] IS NULL OR id=ANY(%s::uuid[]))
        """, (user_id, ids, ids)):
            put("favorite", str(item), version, dict(name=name, reds=reds, blue=blue))

    if (targets := keys("analysis")) != []:
        for target, version, start, end, mode, updated in conn.execute("""
            SELECT target, version, range_start, range_end, view_mode, updated_at FROM shicai.analysis
            WHERE user_id=%s AND (%s::text[] IS NULL OR target=ANY(%s::text[]))
        """, (user_id, targets, targets)):
            put("analysis", target, version, dict(startCode=start, endCode=end, connected=mode == "lines",
                                                  updatedAt=int(updated.timestamp() * 1000), marks=[]))
        for target, item, kind, a_code, a_color, a_num, b_code, b_color, b_num in conn.execute("""
            SELECT target, id, kind, a_issue, a_color, a_num, b_issue, b_color, b_num FROM shicai.mark
            WHERE user_id=%s AND (%s::text[] IS NULL OR target=ANY(%s::text[]))
            ORDER BY id
        """, (user_id, targets, targets)):
            mark = dict(id=str(item), kind=kind, a=dict(code=a_code, color=a_color, n=a_num))
            if kind == "line":
                mark["b"] = dict(code=b_code, color=b_color, n=b_num)
            result["analysis", target]["value"]["marks"].append(mark)

    # Log pruning must keep the latest tombstone of each absent object.
    # A stale device cannot recreate it with base_version=0.
    missing = None if wanted is None else [key for _, key in wanted - result.keys()]
    if missing != []:
        for entity, key, version, joint in latest_removals(conn, user_id, missing):
            if (entity, key) not in result and (wanted is None or (entity, key) in wanted):
                put(entity, key, version, None, True)
                if joint:
                    result[entity, key]["history_deleted"] = True
    return result


def changes(store: SheetStore, user_id: UUID, after: int | None = None, limit: int = 50) -> dict:
    if (type(limit) is not int or not 1 <= limit <= 100
            or after is not None and (type(after) is not int or not 0 <= after < 2**53)):
        raise SheetError("INVALID_SYNC")
    with store._transaction(user_id) as conn:
        bounds = conn.execute("""
            SELECT sync_floor, sync_version FROM shicai.app_user WHERE id=%s FOR SHARE
        """, (user_id,)).fetchone()
        if not bounds:
            raise SheetError("SHEET_UNAVAILABLE")
        floor, head = bounds
        if after is None or not floor <= after <= head:
            current = _read(conn, user_id)
            return dict(cursor=head, reset=True, more=False, changes=list(current.values()))
        if after == head:
            return dict(cursor=head, reset=False, more=False, changes=[])

        # A sheet confirmation may change both the sheet and draft. Limit the
        # number of whole account revisions, never the number of entities.
        rows = conn.execute("""
            SELECT DISTINCT revision FROM shicai.change_log
            WHERE user_id=%s AND revision>%s AND revision<=%s ORDER BY revision LIMIT %s
        """, (user_id, after, head, limit + 1)).fetchall()
        more = len(rows) > limit
        cursor = rows[limit - 1][0] if more else head
        pointers = conn.execute("""
            SELECT entity, entity_key FROM shicai.change_log
            WHERE user_id=%s AND revision>%s AND revision<=%s
            GROUP BY entity, entity_key ORDER BY max(revision), entity, entity_key
        """, (user_id, after, cursor)).fetchall()
        current = _read(conn, user_id, set(pointers))
        if len(current) != len(pointers):
            raise SheetError("SHEET_UNAVAILABLE")
        return dict(cursor=cursor, reset=False, more=more, changes=[current[p] for p in pointers])


def _check_target(conn: Connection, key: str, entity: str, value: dict) -> None:
    row = conn.execute("""
        SELECT sort_key, schedule_state, sealed_at, selection_from <= clock_timestamp()
        FROM shicai.lock_issue(%s)
    """, (key,)).fetchone()
    if not row or (row[1] != "verified" and row[2] is None):
        raise SheetError("SCHEDULE_UNKNOWN")
    if row[2] is None and not row[3]:
        raise SheetError("ISSUE_CLOSED")
    if entity != "analysis":
        return

    # Changing the chart range may hide older marks. Endpoints need only be
    # in the known history or on this issue's own scratch row.
    codes = analysis_codes(value)
    order = dict(conn.execute("""
        SELECT code, sort_key FROM shicai.issue WHERE code=ANY(%s::text[])
    """, (list(codes),)).fetchall())
    if not valid_analysis_range(value, codes, order, row[0]):
        raise SheetError("INVALID_SYNC")


def analysis_codes(value: dict) -> set[str]:
    codes = {value["startCode"], value["endCode"]}
    for mark in value["marks"]:
        codes.add(mark["a"]["code"])
        if mark["kind"] == "line":
            codes.add(mark["b"]["code"])
    return codes


def valid_analysis_range(value: dict, codes: set[str], order: dict[str, int], target: int) -> bool:
    return (codes <= order.keys() and order[value["startCode"]] <= order[value["endCode"]] < target
            and all(order[code] <= target for code in codes))


def latest_removals(conn: Connection, user_id: UUID, keys: list[str] | None):
    # The two retained deletion events share a revision only when the user
    # selected both. Clearing the drawing separately must not lock it.
    return conn.execute("""
        WITH latest AS (
            SELECT user_id, entity, entity_key, max(revision) AS revision FROM shicai.change_log
            WHERE user_id=%s AND removed AND (%s::text[] IS NULL OR entity_key=ANY(%s::text[]))
            GROUP BY user_id, entity, entity_key
        )
        SELECT a.entity, a.entity_key, a.revision, s.revision IS NOT NULL
        FROM latest a LEFT JOIN shicai.change_log s
          ON a.entity='analysis' AND s.user_id=a.user_id AND s.revision=a.revision
          AND s.entity='sheet' AND s.entity_key=a.entity_key AND s.removed
    """, (user_id, keys, keys))


def _save_analysis(conn, user_id, target, value, revision, stamp):
    if value is None:
        conn.execute("DELETE FROM shicai.analysis WHERE user_id=%s AND target=%s", (user_id, target))
        return
    conn.execute("""
        INSERT INTO shicai.analysis(user_id, target, range_start, range_end, view_mode, version, updated_at)
        VALUES (%s,%s,%s,%s,%s,%s,%s)
        ON CONFLICT (user_id, target) DO UPDATE SET
            range_start=excluded.range_start, range_end=excluded.range_end, view_mode=excluded.view_mode,
            version=excluded.version, updated_at=excluded.updated_at
    """, (user_id, target, value["startCode"], value["endCode"],
          "lines" if value["connected"] else "distribution", revision, stamp))
    conn.execute("DELETE FROM shicai.mark WHERE user_id=%s AND target=%s", (user_id, target))
    rows = mark_rows(user_id, target, value)
    if conn.execute("""
        SELECT 1 FROM shicai.mark WHERE user_id=%s AND id=ANY(%s::uuid[]) LIMIT 1
    """, (user_id, [r[2] for r in rows])).fetchone():
        raise SheetError("INVALID_SYNC")
    insert_marks(conn, rows)


def mark_rows(user_id, target, value):
    rows = []
    for mark in value["marks"]:
        a, b = mark["a"], mark.get("b", {})
        rows.append((user_id, target, UUID(mark["id"]), mark["kind"], a["code"], a["color"], a["n"],
                     b.get("code"), b.get("color"), b.get("n")))
    return rows


def insert_marks(conn, rows):
    with conn.cursor() as cursor:
        cursor.executemany("""
            INSERT INTO shicai.mark(user_id, target, id, kind, a_issue, a_color, a_num, b_issue, b_color, b_num)
            VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
        """, rows)


def _save_draft(conn, user_id, code, value, revision, stamp, *, copy_id: UUID | None = None):
    from psycopg.types.json import Jsonb

    item = copy_id or primary_draft(user_id, code)
    if value is None:
        conn.execute("DELETE FROM shicai.draft WHERE user_id=%s AND id=%s", (user_id, item))
        return
    rules = Jsonb(dict(locked=value["locked"], excluded=value["excluded"]))
    # Recheck the schedule at the statement that persists the draft.
    row = conn.execute("""
        INSERT INTO shicai.draft(user_id, id, code, reds, blue, rules, origin, version, updated_at)
        SELECT %s,%s,i.code,%s,%s,%s,%s,%s,%s FROM shicai.issue i
        WHERE i.code=%s AND shicai.can_confirm(i, clock_timestamp())
        ON CONFLICT (user_id, id) DO UPDATE SET
            reds=excluded.reds, blue=excluded.blue, rules=excluded.rules, origin=excluded.origin,
            version=excluded.version, updated_at=excluded.updated_at
        RETURNING id
    """, (user_id, item, value["pick"]["reds"], value["pick"]["blue"], rules,
          value["origin"], revision, stamp, code)).fetchone()
    if not row:
        raise SheetError("ISSUE_CLOSED")


def _save_favorite(conn, user_id, key, value, revision, stamp):
    if value is None:
        conn.execute("DELETE FROM shicai.favorite WHERE user_id=%s AND id=%s", (user_id, UUID(key)))
        return
    conn.execute("""
        INSERT INTO shicai.favorite(user_id, id, label, reds, blue, version, updated_at)
        VALUES (%s,%s,%s,%s,%s,%s,%s)
        ON CONFLICT (user_id, id) DO UPDATE SET label=excluded.label, reds=excluded.reds,
            blue=excluded.blue, version=excluded.version, updated_at=excluded.updated_at
    """, (user_id, UUID(key), value["name"], value["reds"], value["blue"], revision, stamp))


def mutate(store: SheetStore, user_id: UUID, entity: str, key: str, *,
           request_id: UUID, base_version: int, value: dict | None) -> dict:
    if (not isinstance(request_id, UUID) or type(base_version) is not int or not 0 <= base_version < 2**53
            or not isinstance(entity, str) or entity not in INPUTS or not isinstance(key, str)):
        raise SheetError("INVALID_SYNC")
    try:
        if not (str(UUID(key)) == key if entity == "favorite" else re.fullmatch("[0-9]+", key)):
            raise SheetError("INVALID_SYNC")
        if value is not None:
            value = INPUTS[entity].model_validate(value).model_dump()
    except ValueError:
        raise SheetError("INVALID_SYNC") from None
    mac = store.payload_mac(b"sync", [str(user_id), entity, key, base_version, value])
    with store._transaction(user_id) as conn:
        revision, receipt = begin_write(conn, user_id, request_id, mac)
        current = _read(conn, user_id, {(entity, key)}).get((entity, key))
        if receipt:
            if not current:
                raise SheetError("SHEET_UNAVAILABLE")
            return dict(revision=revision, replayed=True, change=current)
        if (current["version"] if current else 0) != base_version:
            raise SheetError("VERSION_CONFLICT")
        if value is None:
            if not current or current["removed"]:
                raise SheetError("VERSION_CONFLICT")
        elif entity != "favorite":
            if current and current.get("history_deleted"):
                raise SheetError("ANALYSIS_DELETED")
            _check_target(conn, key, entity, value)
            if entity == "draft" and current and not current["removed"]:
                # Never let an upsert wait on the draft after testing the cutoff.
                conn.execute("SELECT id FROM shicai.draft WHERE user_id=%s AND id=%s FOR UPDATE",
                             (user_id, primary_draft(user_id, key)))
        stamp = conn.execute("SELECT clock_timestamp()").fetchone()[0]
        save = {"draft": _save_draft, "favorite": _save_favorite, "analysis": _save_analysis}[entity]
        save(conn, user_id, key, value, revision, stamp)
        finish_write(conn, user_id, request_id, mac, revision, stamp, [(entity, key, value is None)])
        updated = _read(conn, user_id, {(entity, key)})[entity, key]
        return dict(revision=revision, replayed=False, change=updated)
