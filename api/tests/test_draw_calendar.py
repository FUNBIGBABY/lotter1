from datetime import date, datetime, timedelta

import pytest

from app.draw_calendar import is_draw_day, scheduled_check
from app.models import BEIJING


@pytest.mark.parametrize("last,first", [
    ("2026-02-12", "2026-02-24"),
    ("2026-09-29", "2026-10-06"),
    ("2027-02-02", "2027-02-14"),
    ("2027-09-30", "2027-10-05"),
])
def test_only_verified_neighbours_around_closures(last, first):
    day, end = date.fromisoformat(last), date.fromisoformat(first)
    assert is_draw_day(day) and is_draw_day(end)
    assert not any(is_draw_day(day + timedelta(days=i)) for i in range(1, (end - day).days))


def test_weekdays_and_explicit_changes():
    monday = date(2026, 12, 14)
    week = [monday + timedelta(days=i) for i in range(7)]
    assert [day for day in week if is_draw_day(day)] == [week[1], week[3], week[6]]
    assert is_draw_day(monday, extra=[monday])
    assert not is_draw_day(week[1], cancelled=[week[1]])
    with pytest.raises(ValueError, match="增开和停开"):
        is_draw_day(monday, extra=[monday], cancelled=[monday])


def test_unknown_year_needs_explicit_confirmation():
    day = date(2028, 1, 2)
    with pytest.raises(ValueError, match="尚未核实"):
        is_draw_day(day)
    assert is_draw_day(day, extra=[day])
    assert not is_draw_day(day, cancelled=[day])


@pytest.mark.parametrize("stamp, expected", [
    ("2026-09-29T13:14:59Z", False),
    ("2026-09-29T13:15:00Z", True),
    ("2026-09-29T15:59:59Z", True),
    ("2026-09-29T16:00:00Z", False),
    ("2026-09-29T23:00:00Z", True),
    ("2026-09-30T00:00:00Z", False),
    ("2026-10-01T21:15:00+08:00", False),
    ("2026-10-02T07:30:00+08:00", False),
    ("2026-10-02T12:00:00+08:00", True),
    ("2026-10-02T13:00:00+08:00", False),
    ("2027-01-01T07:30:00+08:00", True),
])
def test_scheduled_checks_use_beijing_dates(stamp, expected):
    assert scheduled_check(datetime.fromisoformat(stamp)) is expected


def test_adjustments_also_control_the_next_morning():
    with pytest.raises(ValueError, match="时区"):
        scheduled_check(datetime(2026, 12, 14, 7, 30))
    for day in (14, 15):
        evening = datetime(2026, 12, day, 21, 15, tzinfo=BEIJING)
        for stamp in (evening, evening + timedelta(hours=10)):
            assert scheduled_check(stamp, extra=[evening.date()])
            assert not scheduled_check(stamp, cancelled=[evening.date()])
