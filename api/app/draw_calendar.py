"""Beijing time checks for local imports. Never infer a sales cutoff or issue code."""

from collections.abc import Collection
from datetime import date, datetime, time, timedelta

from .models import BEIJING

# Both endpoints are closed. See docs/DRAW_SOURCES.md for the ministry notices.
_CLOSURES = {
    2026: (  # https://www.mof.gov.cn/gp/xxgkml/zhs/202512/t20251225_3980248.htm
        (date(2026, 2, 14), date(2026, 2, 23)),
        (date(2026, 10, 1), date(2026, 10, 4)),
    ),
    2027: (  # https://zhs.mof.gov.cn/zhengcefabu/202612/t20261210_4006271.htm
        (date(2027, 2, 4), date(2027, 2, 13)),
        (date(2027, 10, 1), date(2027, 10, 4)),
    ),
}


def is_draw_day(day: date, *, extra: Collection[date] = (), cancelled: Collection[date] = ()) -> bool:
    """Explicit, independently checked adjustments override the annual calendar."""
    if day in extra and day in cancelled:
        raise ValueError(f"{day} 同时标为增开和停开")
    if day in extra or day in cancelled:
        return day in extra
    if day.year not in _CLOSURES:
        raise ValueError(f"{day.year} 年休市安排尚未核实")
    closed = any(start <= day <= end for start, end in _CLOSURES[day.year])
    return not closed and day.weekday() in (1, 3, 6)


def scheduled_check(now: datetime, *, extra: Collection[date] = (), cancelled: Collection[date] = ()) -> bool:
    """Filter timer wakeups. The daily noon pass also covers late files and schedule changes."""
    if now.utcoffset() is None:
        raise ValueError("定时检查必须提供带时区的时间")
    local = now.astimezone(BEIJING)
    if local.hour == 12:
        return True
    if local.hour == 7:
        day = local.date() - timedelta(days=1)
    elif local.time() >= time(21, 15):
        day = local.date()
    else:
        return False
    return is_draw_day(day, extra=extra, cancelled=cancelled)
