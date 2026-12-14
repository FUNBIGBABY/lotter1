"""Import approved guest records and replay the exact per-item decisions."""

from hmac import compare_digest
from typing import Literal, Self
from uuid import UUID, uuid4

from pydantic import Field, model_validator

from .models import Code, Model
from .sheet_store import SheetError, SheetStore, _accept, begin_write, primary_draft, record_changes
from .sheets import PickFields, SheetMutation, Version
from .sync_models import RecordId, SyncAnalysis, SyncDraft, SyncFavorite
from .sync_store import _save_draft, analysis_codes, insert_marks, latest_removals, mark_rows, valid_analysis_range


class ImportPick(PickFields):
    id: RecordId
    issue: Code


class ImportDraft(Model):
    id: RecordId
    issue: Code
    mode: Literal["primary", "copy", "replace"]
    value: SyncDraft


class ImportFavorite(Model):
    id: RecordId
    value: SyncFavorite


class ImportAnalysis(Model):
    issue: Code
    value: SyncAnalysis


class ImportInput(SheetMutation):
    source_id: RecordId
    base_version: Version = Field(description="预览时的账号同步游标")
    picks: list[ImportPick] = Field(max_length=500)
    drafts: list[ImportDraft] = Field(max_length=1)
    favorites: list[ImportFavorite] = Field(max_length=500)
    analyses: list[ImportAnalysis] = Field(max_length=100, description="每期一份，合计最多 1000 个图形")

    @model_validator(mode="after")
    def check_batch(self) -> Self:
        if not (self.picks or self.drafts or self.favorites or self.analyses):
            raise ValueError("请选择要导入的记录")
        if len({item.issue for item in self.picks + self.drafts}) > 1:
            raise ValueError("只能导入当前可编辑期的号码单和草稿")
        if len({a.issue for a in self.analyses}) != len(self.analyses):
            raise ValueError("同一期不能提交多份分析")
        marks = [mark for a in self.analyses for mark in a.value.marks]
        if len(marks) > 1000:
            raise ValueError("标记过多")
        for items in (self.picks, self.favorites, marks):
            if len({item.id for item in items}) != len(items):
                raise ValueError("本机记录编号重复")
        return self


ImportStatus = Literal["imported", "duplicate", "conflict", "closed", "unknown_issue", "invalid"]


class ImportItemResult(Model):
    kind: Literal["pick", "draft", "favorite", "mark"]
    local_id: RecordId
    status: ImportStatus


class ImportResult(Model):
    request_id: UUID
    operation_id: UUID = Field(description="原始导入请求体的 request_id")
    replayed: bool
    revision: Version
    imported: Version
    skipped: Version
    items: list[ImportItemResult] = Field(
        min_length=1, max_length=2001, description="按请求顺序逐注、逐份草稿、逐组收藏、逐个图形返回结果")

    @model_validator(mode="after")
    def check_counts(self) -> Self:
        if (self.imported + self.skipped != len(self.items)
                or self.imported != sum(item.status == "imported" for item in self.items)):
            raise ValueError("逐项结果与导入数量不符")
        return self


def _item_digests(store: SheetStore, user_id: UUID, body: ImportInput) -> dict[tuple[str, str], bytes]:
    # Hash before taking an account lock. The receipt identifies the local
    # draft content, independent of the chosen destination.
    digests = {}

    def add(kind, item, data):
        digests[kind, item.id] = store.payload_mac(
            b"import-item", [str(user_id), body.source_id, kind, item.id, data])

    for item in body.picks:
        add("pick", item, item.model_dump())
    for item in body.drafts:
        add("draft", item, item.model_dump(exclude={"mode"}))
    for item in body.favorites:
        add("favorite", item, item.value.model_dump())
    for analysis in body.analyses:
        for mark in analysis.value.marks:
            add("mark", mark, [analysis.issue, mark.model_dump()])
    return digests


def _pending(conn, user_id, body, digests, decisions):
    # Different attempts from the same source cannot restore old versions.
    # Keep the ordered digest keys intact for building the operation receipt.
    for kind, local_id, digest in conn.execute("""
        SELECT kind, local_id, payload_mac FROM shicai.import_receipt
        WHERE user_id=%s AND source_id=%s AND local_id=ANY(%s::uuid[])
    """, (user_id, UUID(body.source_id), [UUID(key) for _, key in digests])):
        key = kind, str(local_id)
        if key in digests:
            decisions[key] = "duplicate" if compare_digest(digests[key], digest) else "conflict"

    analyses = []
    for analysis in body.analyses:
        keys = [("mark", mark.id) for mark in analysis.value.marks]
        if not any(key in decisions for key in keys):
            analyses.append(analysis)
        else:
            # Don't reconstruct a previously imported (and possibly removed)
            # drawing by mixing its old marks with later edits.
            for key in keys:
                decisions.setdefault(key, "conflict")
    return body.model_copy(update=dict(
        picks=[p for p in body.picks if ("pick", p.id) not in decisions],
        drafts=[d for d in body.drafts if ("draft", d.id) not in decisions],
        favorites=[f for f in body.favorites if ("favorite", f.id) not in decisions],
        analyses=analyses,
    ))


def _prepare_picks(conn, user_id, picks, targets, decisions):
    if not picks:
        return []
    code = picks[0].issue
    sheet = conn.execute("""
        SELECT version, history_deleted_at FROM shicai.sheet WHERE user_id=%s AND code=%s FOR UPDATE
    """, (user_id, code)).fetchone()
    if sheet and sheet[1] is not None:
        raise SheetError("ISSUE_CLOSED")
    if sheet and sheet[0] >= 2**53 - 1:
        raise SheetError("SHEET_UNAVAILABLE")
    entries = {}
    position = 0
    for item, position, reds, blue in conn.execute("""
        SELECT id, position, reds::integer[], blue::smallint FROM shicai.pick
        WHERE user_id=%s AND code=%s ORDER BY position FOR UPDATE
    """, (user_id, code)):
        entries[tuple(reds), blue] = item
    rows = []
    for p in picks:
        key = tuple(p.reds), p.blue
        decisions["pick", p.id] = "duplicate" if key in entries else "imported"
        if key not in entries:
            entries[key] = uuid4()
            position += 1
            rows.append((user_id, code, entries[key], position, p.reds, p.blue, p.origin))
        targets["pick", p.id] = entries[key]
    return rows


def _prepare_draft(conn, user_id, draft, targets, decisions):
    main = primary_draft(user_id, draft.issue)
    rows = conn.execute("""
        SELECT id, origin, reds, blue::smallint, rules FROM shicai.draft
        WHERE user_id=%s AND code=%s FOR UPDATE
    """, (user_id, draft.issue)).fetchall()
    existing = {item: dict(origin=origin, pick=dict(reds=reds, blue=blue), **rules)
                for item, origin, reds, blue, rules in rows}
    expects_main = draft.mode in ("copy", "replace")
    if (main in existing) != expects_main:
        decisions["draft", draft.id] = "conflict"
        return None
    value = draft.value.model_dump()
    for item, previous in existing.items():
        if previous == value and (item == main or draft.mode == "copy"):
            decisions["draft", draft.id] = "duplicate"
            targets["draft", draft.id] = item
            return None
    copy_id = uuid4() if draft.mode == "copy" else None
    decisions["draft", draft.id] = "imported"
    targets["draft", draft.id] = copy_id or main
    return (draft.issue, value, copy_id)


def _prepare_favorites(conn, user_id, favorites, targets, decisions):
    if not favorites:
        return []
    groups = {(name, tuple(reds), blue): item for item, name, reds, blue in conn.execute("""
        SELECT id, label, reds::integer[], blue::smallint FROM shicai.favorite
        WHERE user_id=%s AND label=ANY(%s::text[])
    """, (user_id, [f.value.name for f in favorites]))}
    rows = []
    for f in favorites:
        v = f.value
        key = v.name, tuple(v.reds), v.blue
        decisions["favorite", f.id] = "duplicate" if key in groups else "imported"
        if key not in groups:
            groups[key] = uuid4()
            rows.append((user_id, groups[key], v.name, v.reds, v.blue))
        targets["favorite", f.id] = groups[key]
    return rows


def _lock_targets(conn, codes):
    # Acquire shared issue locks in the same stable order for all imports.
    if not codes:
        return {}
    return {code: (order, status, editable) for code, order, status, editable in conn.execute("""
        SELECT i.code, i.sort_key,
               CASE WHEN i.sealed_at IS NOT NULL THEN NULL
                    WHEN i.schedule_state <> 'verified' THEN 'unknown_issue'
                    WHEN i.selection_from > clock_timestamp() THEN 'closed' END,
               shicai.can_confirm(i, clock_timestamp())
        FROM unnest(%s::text[]) t(target) CROSS JOIN LATERAL shicai.lock_issue(t.target) i
    """, (sorted(codes),))}


def _selection(conn, user_id, code, issue, pending, revision, decisions, targets):
    # Picks and the draft share one eligibility window. A lock wait can
    # cross the cutoff even though the initial preview was still editable.
    status = issue[1] if issue else "unknown_issue"
    if not status and issue[2]:
        try:
            # Roll back the sheet version too if the draft crosses cutoff
            # after the sheet was accepted. Independent categories survive.
            with conn.transaction():
                picks = _prepare_picks(conn, user_id, pending.picks, targets, decisions)
                draft = (_prepare_draft(conn, user_id, pending.drafts[0], targets, decisions)
                         if pending.drafts else None)
                stamp = _accept(conn, user_id, code) if picks else conn.execute("SELECT clock_timestamp()").fetchone()[0]
                events = []
                if draft:
                    _, value, copy_id = draft
                    _save_draft(conn, user_id, code, value, revision, stamp, copy_id=copy_id)
                    events.append(("draft", f"{code}:{copy_id}" if copy_id else code, False))
                if picks:
                    with conn.cursor() as cursor:
                        cursor.executemany("""
                            INSERT INTO shicai.pick(user_id, code, id, position, reds, blue, origin,
                                                    imported, accepted_at)
                            VALUES (%s,%s,%s,%s,%s,%s,%s,true,%s)
                        """, [(*row, stamp) for row in picks])
                    events.append(("sheet", code, False))
                return events, stamp
        except SheetError as exc:
            if exc.code != "ISSUE_CLOSED":
                raise
    for kind, items in (("pick", pending.picks), ("draft", pending.drafts)):
        for item in items:
            targets.pop((kind, item.id), None)
            decisions[kind, item.id] = status or "closed"
    return [], None


def _analyses(conn, user_id, values, issues, decisions, targets, revision, stamp):
    if not values:
        return []
    # Validate every target as one drawing. Query the union of the ranges
    # and endpoints once, even when the batch contains many historical issues.
    codes = {key: analysis_codes(value) for key, value in values.items()}
    order = dict(conn.execute("""
        SELECT code, sort_key FROM shicai.issue WHERE code=ANY(%s::text[])
    """, (list(set().union(*codes.values())),)).fetchall())
    existing = {row[0] for row in conn.execute("""
        SELECT target FROM shicai.analysis WHERE user_id=%s AND target=ANY(%s::text[])
    """, (user_id, list(values)))}
    existing.update(key for _, key, _, joint in latest_removals(conn, user_id, list(values)) if joint)
    ids = [UUID(mark["id"]) for value in values.values() for mark in value["marks"]]
    used = {str(row[0]) for row in conn.execute("""
        SELECT id FROM shicai.mark WHERE user_id=%s AND id=ANY(%s::uuid[])
    """, (user_id, ids))}
    headers, drawings, events = [], [], []
    for code, value in values.items():
        issue = issues.get(code)
        status = issue[1] if issue else "unknown_issue"
        if not status:
            if code in existing or any(mark["id"] in used for mark in value["marks"]):
                status = "conflict"
            elif not valid_analysis_range(value, codes[code], order, issue[0]):
                status = "invalid"
        for mark in value["marks"]:
            decisions["mark", mark["id"]] = status or "imported"
            if not status:
                targets["mark", mark["id"]] = UUID(mark["id"])
        if not status:
            headers.append((user_id, code, value["startCode"], value["endCode"],
                            "lines" if value["connected"] else "distribution", revision, stamp))
            drawings.extend(mark_rows(user_id, code, value))
            events.append(("analysis", code, False))
    if headers:
        with conn.cursor() as cursor:
            cursor.executemany("""
                INSERT INTO shicai.analysis(user_id, target, range_start, range_end, view_mode, version, updated_at)
                VALUES (%s,%s,%s,%s,%s,%s,%s)
            """, headers)
        insert_marks(conn, drawings)
    return events


def _result(body, revision, keys, statuses, *, replayed):
    if not statuses or len(statuses) != len(keys):
        # Pre-U07 receipts cannot reconstruct which source items succeeded.
        raise SheetError("IMPORT_RECEIPT_UNAVAILABLE")
    items = [dict(kind=kind, local_id=key, status=status)
             for (kind, key), status in zip(keys, statuses, strict=True)]
    imported = statuses.count("imported")
    return dict(operation_id=body.request_id, revision=revision, replayed=replayed,
                imported=imported, skipped=len(items) - imported, items=items)


def apply(store: SheetStore, user_id: UUID, body: ImportInput) -> dict:
    mac = store.payload_mac(b"import", [str(user_id), body.model_dump(mode="json")])
    digests = _item_digests(store, user_id, body)
    with store._transaction(user_id) as conn:
        revision, receipt = begin_write(conn, user_id, body.request_id, mac)
        if receipt:
            # begin_write has already checked the whole request MAC. Replay
            # before checking the cursor or reading any current user data.
            statuses = conn.execute("""
                SELECT import_statuses FROM shicai.write_receipt WHERE user_id=%s AND request_id=%s
            """, (user_id, body.request_id)).fetchone()[0]
            return _result(body, revision, digests, statuses, replayed=True)
        if body.base_version != revision - 1:
            raise SheetError("VERSION_CONFLICT")

        decisions, targets = {}, {}
        pending = _pending(conn, user_id, body, digests, decisions)
        active = next((item.issue for item in pending.picks + pending.drafts), None)
        analyses = {a.issue: a.value.model_dump() for a in pending.analyses}
        issues = _lock_targets(conn, set(analyses) | ({active} if active else set()))
        events, stamp = [], None
        if active:
            events, stamp = _selection(conn, user_id, active, issues.get(active), pending,
                                       revision, decisions, targets)
        if stamp is None:
            stamp = conn.execute("SELECT clock_timestamp()").fetchone()[0]
        events.extend(_analyses(conn, user_id, analyses, issues, decisions, targets, revision, stamp))
        favorites = _prepare_favorites(conn, user_id, pending.favorites, targets, decisions)
        source = UUID(body.source_id)
        with conn.cursor() as cursor:
            if favorites:
                cursor.executemany("""
                    INSERT INTO shicai.favorite(user_id, id, label, reds, blue, version, updated_at)
                    VALUES (%s,%s,%s,%s,%s,%s,%s)
                """, [(*row, revision, stamp) for row in favorites])
                events.extend(("favorite", str(row[1]), False) for row in favorites)
            if targets:
                cursor.executemany("""
                    INSERT INTO shicai.import_receipt(user_id, source_id, kind, local_id,
                                                      payload_mac, target_id, imported_at)
                    VALUES (%s,%s,%s,%s,%s,%s,%s)
                """, [(user_id, source, kind, UUID(key), digests[kind, key], target, stamp)
                      for (kind, key), target in targets.items()])
        if events:
            record_changes(conn, user_id, revision, events)
        else:
            revision -= 1
        # Store only the ordered statuses. The authenticated request supplies
        # IDs on replay. Never persist a copy of guest data in the receipt.
        statuses = [decisions[key] for key in digests]
        conn.execute("""
            INSERT INTO shicai.write_receipt(user_id, request_id, payload_mac, entity, entity_key,
                                             revision, accepted_at, import_statuses)
            VALUES (%s,%s,%s,'import',%s,%s,%s,%s)
        """, (user_id, body.request_id, mac, body.source_id, revision, stamp, statuses))
        return _result(body, revision, digests, statuses, replayed=False)
