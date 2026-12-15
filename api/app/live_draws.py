"""Reconcile two public SSQ archives into the isolated personal publication."""

from datetime import date, datetime, time, timedelta
from hashlib import sha256

from .draw_calendar import is_draw_day
from .ingest import Approval, Batch, Plan, ResultRow, reconcile
from .models import BEIJING, Snapshot
from .official_sources import Draw, GX_URLS, SH_URL

# This is the local record lock, never an assertion about official ticket sales.
LOCAL_RULE = "personal:20:00+08:00 https://www.gxcaipiao.com.cn/rule/ssq.html"
PUBLICATION_TIME = time(21, 15)


def _calendar():
    days = {}
    for year in (2026, 2027):
        day = date(year, 1, 1)
        number = 0
        while day.year == year:
            if is_draw_day(day):
                number += 1
                days[f"{year}{number:03}"] = day
            day += timedelta(days=1)
    return days


DAYS = _calendar()
CODES = tuple(DAYS)
POSITIONS = {code: i for i, code in enumerate(CODES)}


def next_check(now: datetime, failed: bool = False) -> datetime:
    """One worker, Beijing noon plus bounded release and next-morning checks."""
    if now.utcoffset() is None:
        raise ValueError("需要带时区的本机时间")
    local = now.astimezone(BEIJING)
    options = []
    for offset in (0, 1):
        day = local.date() + timedelta(days=offset)
        slots = [time(12)]
        if day in DAYS.values():
            slots += [time(21, 20), time(21, 45), time(22, 30)]
        if day - timedelta(days=1) in DAYS.values():
            slots.append(time(7))
        options.extend(datetime.combine(day, slot, BEIJING) for slot in slots)
    if failed:
        options.append(local + timedelta(minutes=30))
    return min(option for option in options if option > local)


def _index(rows: list[Draw], urls: tuple[str, ...]) -> dict[str, Draw]:
    indexed = {}
    for row in rows:
        if row.source_ref not in urls or row.code in indexed or row.code not in DAYS:
            raise ValueError("来源、期号或休市日历未核实")
        # Validate both observations independently before the batch merger,
        # which normally accepts one usable observation from a set of rows.
        validated = ResultRow.model_validate(_row(row, row.source_ref))
        if tuple(validated.reds) != row.reds:
            raise ValueError("来源红球顺序未经标准化")
        indexed[row.code] = row
    if not indexed:
        raise ValueError("缺少开奖数据")
    return indexed


def _row(row: Draw, sources: str):
    return dict(code=row.code, draw_date=row.draw_date.isoformat(), reds=list(row.reds),
                blue=row.blue, source_ref=sources)


def _plan(code, known, window):
    index = POSITIONS[code]
    previous = CODES[index - 1] if index else None
    fields = {}
    if window and previous:
        def end(day):
            return datetime.combine(day, time(20), BEIJING)
        fields = dict(schedule_state="verified", selection_from=end(DAYS[previous]),
                      cutoff_at=end(DAYS[code]), schedule_source=LOCAL_RULE)
    return Plan(code=code, draw_date=DAYS[code], sort_key=int(code),
                previous_code=previous if previous in known else None, **fields)


def _digest(gx, sh):
    return sha256("\n".join(f"{r.code} {r.source_ref} {r.source_digest}"
                            for rows in (gx, sh) for r in rows.values()).encode()).hexdigest()


def combine(current: Snapshot | None, pages: tuple[list[Draw], list[Draw]], now: datetime,
            approval: Approval | None = None) -> tuple[Snapshot, list[str]]:
    """Only a matching pair can introduce verified numbers. Never rewrite a published version."""
    if now.utcoffset() is None:
        raise ValueError("需要带时区的本机时间")
    now = now.astimezone(BEIJING)
    gx, sh = _index(pages[0], GX_URLS), _index(pages[1], (SH_URL,))
    both = gx.keys() & sh.keys()
    if not both:
        raise ValueError("两份开奖历史没有共同期次")
    old = {r.code: r for r in current.issues} if current else {}
    for issue in old.values():
        if DAYS.get(issue.code) != issue.draw_date or issue.sort_key != int(issue.code):
            raise ValueError("旧期次与开奖日历不符")
    digest = _digest(gx, sh)
    issues = []
    results, confirmed, seen = [], set(), set()
    for code in sorted(both):
        a, b = gx[code], sh[code]
        if DAYS[code] > now.date() or (DAYS[code] == now.date() and now.time() < PUBLICATION_TIME):
            issues.append(f"第 {code} 期尚未到常规开奖时间")
            continue
        if a.draw_date != DAYS[code] or b.draw_date != DAYS[code]:
            issues.append(f"第 {code} 期日期与日历不符")
            # Invalid evidence cannot replace a previously published result.
            if code in old:
                results.append({"code": code})
            continue
        seen.add(code)
        ref = a.source_ref + " | " + b.source_ref
        results.append(_row(a, ref))
        if (a.reds, a.blue) != (b.reds, b.blue):
            results.append(_row(b, ref))
        else:
            confirmed.add(code)

    if not confirmed and not current:
        raise ValueError("没有可发布的共同结果")
    # Exclude a stale tail from one source, but report missing internal rows.
    first = max(min(gx), min(sh))
    last = max(max(gx), max(sh))
    for code in CODES[POSITIONS[first]:POSITIONS[last] + 1]:
        if code not in both:
            issues.append(f"第 {code} 期未取得两份公告")
    # Never extrapolate more than two local selection windows from a checked draw.
    windows = set()
    if confirmed:
        anchor = POSITIONS[max(confirmed)]
        windows.update(CODES[anchor + 1:anchor + 3])
        if not windows:
            issues.append("下一年度开奖日历待核实")
    known = set(old) | seen | windows
    plans = []
    for code in sorted(known):
        previous = old.get(code)
        window = code in windows or DAYS[code] == now.date()
        if previous and previous.previous_code is not None:
            continue
        plan = _plan(code, known, window and not previous)
        if not previous or plan.previous_code:
            plans.append(plan)
    if approval:
        if approval.code not in confirmed:
            raise ValueError("两家来源尚未同时确认更正")
        single = [r for r in results if r["code"] == approval.code]
        published, _ = reconcile(current, Batch(schema_version=1, observed_at=now, results=single),
                                 now, digest, approval=approval)
    elif plans or results:
        batch = Batch(schema_version=1, observed_at=now, issues=plans, results=results)
        published, _ = reconcile(current, batch, now, digest)
    else:
        published = current
    if not published or not any(r.revisions for r in published.issues):
        raise ValueError("没有可用的开奖历史")
    if any(r.previous_code is None for r in published.issues[1:]):
        issues.append("历史窗口之间存在缺口，未跨期连线")
    for r in published.issues:
        if r.result_state == "review":
            issues.append(f"第 {r.code} 期需要复核")
        elif r.result_state == "pending" and r.cutoff_at and r.cutoff_at <= now:
            issues.append(f"第 {r.code} 期等待公告")
    if old and any(r.result_state == "verified" and r.code > last for r in old.values()):
        issues.append("公告列表落后于本机记录")
    return published, issues
