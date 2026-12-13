"""Merge a controlled input batch without trusting its result versions or publication state."""

from collections import defaultdict
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from typing import Literal

from pydantic import AwareDatetime, Field, ValidationError, field_validator

from .draw_calendar import is_draw_day
from .models import BEIJING, Blue, Code, Model, Record, Red, RevisionEntry, Schedule, Snapshot


class Plan(Model):
    code: Code
    sort_key: int
    draw_date: date
    previous_code: Code | None
    schedule_state: Schedule | None = None
    selection_from: AwareDatetime | None = None
    cutoff_at: AwareDatetime | None = None
    schedule_source: str | None = None


class Batch(Model):
    schema_version: Literal[1]
    observed_at: AwareDatetime
    issues: list[Plan] = Field(default_factory=list)
    # Validate numbers per observation, so a bad row does not block unrelated draws.
    results: list[dict] = Field(default_factory=list)

    @field_validator("observed_at", mode="before")
    @classmethod
    def require_iso_time(cls, value):
        if isinstance(value, datetime):
            return value
        if not isinstance(value, str) or "T" not in value:
            raise ValueError("采集时刻须为带时区的 ISO 日期时间")
        return datetime.fromisoformat(value)


class ResultRow(Model):
    code: Code
    draw_date: str
    source_ref: str = Field(min_length=1, max_length=512)
    reds: list[Red] = Field(min_length=6, max_length=6)
    blue: Blue

    @field_validator("reds")
    @classmethod
    def normalize(cls, values: list[int]) -> list[int]:
        if len(set(values)) != 6:
            raise ValueError("红球重复")
        return sorted(values)


@dataclass(frozen=True)
class Approval:
    code: str
    generation: int
    reason: str


@dataclass(frozen=True)
class Calendar:
    extra: tuple[date, ...] = ()
    cancelled: tuple[date, ...] = ()

    def __post_init__(self):
        if set(self.extra).intersection(self.cancelled):
            raise ValueError("同一天不能同时增开和停开")

    def allows(self, day: date) -> bool:
        return is_draw_day(day, extra=self.extra, cancelled=self.cancelled)


def merge_plans(records: dict[str, Record], batch: Batch, calendar: Calendar, now: datetime) -> None:
    plans = {}
    for plan in batch.issues:
        if plan.code in plans:
            if plans[plan.code] == plan:
                continue
            raise ValueError(f"{plan.code} 期安排重复且不一致")
        if plan.schedule_state != "suspended" and not calendar.allows(plan.draw_date):
            raise ValueError(f"{plan.code} 期不在开奖日历中")
        plans[plan.code] = plan
        record = records.get(plan.code)
        if not record:
            record = Record(code=plan.code, draw_date=plan.draw_date, sort_key=plan.sort_key,
                            previous_code=plan.previous_code, schedule_state="pending",
                            selection_from=None, cutoff_at=None, result_state="pending")
            records[plan.code] = record
        if (record.sort_key, record.draw_date) != (plan.sort_key, plan.draw_date):
            raise ValueError(f"{plan.code} 期原日期或排序与输入冲突")
        if record.previous_code != plan.previous_code:
            if record.previous_code is not None:
                raise ValueError(f"{plan.code} 期前驱与已发布记录冲突")
            record.previous_code = plan.previous_code  # backfill a previously unknown link
        if plan.schedule_state is None:
            if plan.cutoff_at or plan.selection_from or plan.schedule_source:
                raise ValueError("提供安排时须说明核验状态")
            continue
        proposed = (plan.schedule_state, plan.selection_from, plan.cutoff_at, plan.schedule_source)
        if proposed == (record.schedule_state, record.selection_from, record.cutoff_at, record.schedule_source):
            continue
        if (record.sealed_at or (record.schedule_checked_at and batch.observed_at <= record.schedule_checked_at)
                or (record.schedule_state == "verified" and record.cutoff_at <= now)):
            raise ValueError(f"{plan.code} 期不能用过期安排改写或重开已截止期次")
        if plan.schedule_state == "verified":
            if (not plan.cutoff_at or not plan.selection_from or not (plan.schedule_source or "").strip()
                    or plan.cutoff_at.astimezone(BEIJING).date() != plan.draw_date):
                raise ValueError(f"{plan.code} 期截止信息不完整或与开奖日期不一致")
        record.schedule_state, record.selection_from, record.cutoff_at, record.schedule_source = proposed
        record.schedule_checked_at = batch.observed_at

    # A declared predecessor must not skip an intervening draw day, even if the
    # skipped record is missing from both the input and the published history.
    for plan in plans.values():
        if plan.previous_code:
            previous = records.get(plan.previous_code)
            if not previous or previous.draw_date >= plan.draw_date:
                raise ValueError(f"{plan.code} 期前驱缺失或次序错误")
            day = previous.draw_date + timedelta(days=1)
            while day < plan.draw_date:
                if calendar.allows(day):
                    raise ValueError(f"{plan.code} 期跨过开奖日，请核实前驱或留空")
                day += timedelta(days=1)


def apply_results(record: Record, rows: list[dict], observed: datetime, now: datetime,
                  digest: str, approval: Approval | None, events: list[dict]) -> None:
    def note(action: str, **details):
        events.append({"code": record.code, "action": action, **details})

    if record.result_observed_at and observed < record.result_observed_at:
        if approval:
            raise ValueError("复核材料早于已有记录")
        note("stale")
        return
    # An unverified cutoff cannot serve as proof that today's sales have ended.
    if (record.schedule_state == "suspended" or
            (record.schedule_state == "verified" and observed < record.cutoff_at) or
            (record.schedule_state != "verified" and observed.astimezone(BEIJING).date() <= record.draw_date)):
        if approval:
            raise ValueError("当前安排不允许确认结果")
        note("not_due")
        return

    candidates = {}
    for raw in rows:
        try:
            row = ResultRow.model_validate(raw)
        except ValidationError as exc:
            error = exc.errors(include_input=False, include_url=False)[0]
            note("invalid", field=error["loc"][0], reason=error["type"])
            continue
        if row.draw_date != record.draw_date.isoformat() or not row.source_ref.strip():
            note("invalid", reason="date_mismatch" if row.draw_date != record.draw_date else "empty_source")
            continue
        key = (tuple(row.reds), row.blue)
        if key in candidates:
            note("duplicate", source=row.source_ref)
        else:
            candidates[key] = row

    old = record.revisions[-1] if record.revisions else None
    candidate = next(iter(candidates.values()), None)
    same = bool(old and candidate and old.reds == candidate.reds and old.blue == candidate.blue)
    if approval:
        if record.result_state != "review" or len(rows) != 1 or not candidate:
            raise ValueError("人工复核须针对一个待核验期提供一条有效结果")
    elif record.review_reason == "conflict":
        note("awaiting_approval")
        return
    elif len(candidates) != 1 or (old and not same):
        conflict = bool(old or len(candidates) > 1)
        reason = "conflict" if conflict else "invalid"
        if record.review_reason != reason:
            record.review_reason = reason
            record.result_state = "review"
            record.result_observed_at = observed
            record.sealed_at = record.sealed_at or now
        note("review", reason=reason, sources=[r.source_ref for r in candidates.values()])
        return
    elif same:
        note("duplicate", source=candidate.source_ref)
        return

    if not same:
        entry = RevisionEntry(version=len(record.revisions) + 1, reds=candidate.reds, blue=candidate.blue,
                              source_ref=candidate.source_ref, checked_at=now, source_digest=digest,
                              reason=approval.reason if approval else "initial")
        record.revisions.append(entry)
        record.active_version = entry.version
    record.result_state = "verified"
    record.review_reason = None
    record.result_observed_at = now if approval else observed
    record.sealed_at = record.sealed_at or now
    note("restored" if same else "verified", version=record.active_version, source=candidate.source_ref)


def reconcile(current: Snapshot | None, batch: Batch, now: datetime, digest: str,
              calendar: Calendar = Calendar(), approval: Approval | None = None) -> tuple[Snapshot, list[dict]]:
    if now.utcoffset() is None:
        raise ValueError("必须使用带时区的本机时钟")
    if batch.observed_at > now or (current and current.published_at > now):
        raise ValueError("批次或当前版本时间晚于本机时钟")
    if not batch.issues and not batch.results:
        raise ValueError("批次为空")
    if approval and (not current or approval.generation != current.generation or not approval.reason.strip()
                     or batch.issues or len(batch.results) != 1 or batch.results[0].get("code") != approval.code):
        raise ValueError("复核须核对当前发布版本、单期号码和复核依据")
    records = {r.code: r.model_copy(deep=True) for r in current.issues} if current else {}
    merge_plans(records, batch, calendar, now)
    groups = defaultdict(list)
    events = []
    for raw in batch.results:
        code = raw.get("code")
        if not isinstance(code, str) or code not in records:
            if approval:
                raise ValueError("复核期号不存在")
            events.append({"action": "unknown_issue", "code": code if isinstance(code, str) else None})
            continue
        groups[code].append(raw)
    for code, rows in groups.items():
        if not calendar.allows(records[code].draw_date):
            if approval:
                raise ValueError("不能确认休市或停开日期的结果")
            events.append({"code": code, "action": "not_due"})
            continue
        apply_results(records[code], rows, batch.observed_at, now, digest, approval, events)
    ordered = sorted(records.values(), key=lambda r: r.sort_key)
    if current and ordered == current.issues:
        return current, events
    # Revalidate nested records after merging, before handing any bytes to publication.
    snapshot = Snapshot(schema_version=1, generation=current.generation + 1 if current else 1,
                        published_at=now, issues=ordered)
    return Snapshot.model_validate_json(snapshot.model_dump_json()), events
