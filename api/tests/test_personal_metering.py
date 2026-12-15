"""L02. No daily gates in personal mode. All provider I/O is intercepted."""

from datetime import timedelta
from pathlib import Path
from uuid import uuid4

import httpx
import pytest

from app import assistant_report
from app.assistant_models import MockAdapter
from app.assistant_quota import MemoryLedger, Policy, QuotaService
from app.assistant_report import as_text, export_html
from app.assistant_trial import options, trial_app
from tests.test_assistant_metering import NOW, QUOTA, body, check, error, guest, send, trial
from tests.test_deepseek_trial import CONSENT, LIVE, ORIGIN, anyio_backend, offline

PERSONAL = Policy(guest_limit=None, budget_units=None)


@pytest.mark.parametrize("limits", [
    dict(guest_limit=None), dict(budget_units=None), dict(guest_limit=0, budget_units=None),
    dict(guest_limit=None, budget_units=None, reserve_units=0),
    dict(guest_limit=None, budget_units=None, charge_units=None),
])
def test_daily_limits_must_be_disabled_together_and_receipts_still_require_units(limits):
    with pytest.raises(ValueError):
        Policy(**limits)


@pytest.mark.anyio
async def test_personal_mock_keeps_receipts_beyond_both_daily_caps(tmp_path, monkeypatch, offline):
    async with trial(MockAdapter(), policy=PERSONAL) as (http, app, _):
        first = await check(http, None)
        assert first["limit"] is None and first["resets_at"].endswith("00:00:00+08:00")
        key = uuid4()
        body(await send(http, key))
        for _ in range(100):
            body(await send(http))
        error(await send(http, key), 409, "REQUEST_COMPLETED")
        await check(http, None)
        snapshot = app.state.assistant_report.snapshot()
    offline.assert_not_called()
    assert snapshot["current_policy"] == dict(daily_limit=None, budget_units=None, reserve_units=2, charge_units=1)
    assert snapshot["ledger"] == dict(success=101, failed=0, reserved=0, uncertain=0, charged_units=101,
                                      held_units=0, remaining_units=None, used_percent=None, can_reserve=True)
    template = Path(assistant_report.__file__).with_name("assistant_report.html")
    folder = tmp_path / "app"
    folder.mkdir()
    (folder / template.name).write_bytes(template.read_bytes())
    monkeypatch.setattr(assistant_report, "__file__", str(folder / "assistant_report.py"))
    for display in (as_text(snapshot), export_html(snapshot).read_text(encoding="utf8")):
        assert "每日不限次" in display and "101" in display
        assert "零预算" not in display and "None" not in display


def test_personal_accounting_still_rolls_over_and_allows_late_settlement():
    now, subject, key = NOW, bytes(32), uuid4()
    meter = QuotaService(MemoryLedger(), PERSONAL, clock=lambda: now)
    meter.reserve(subject, key)
    assert meter.finish(subject, key, "uncertain", None)
    assert meter.usage(subject).pending == 1
    now += timedelta(minutes=1)
    assert meter.usage(subject).pending == 0
    assert meter.totals(NOW.date()).held_units == 2
    assert meter.finish(subject, key, "failed", 1)
    assert meter.totals(NOW.date()).charged_units == 1
    assert meter.totals().charged_units == 0


@pytest.mark.anyio
async def test_personal_lifetime_attempts_are_shared_with_limited_trial_and_never_reset(offline):
    # Both apps use the same disposable, network-isolated ledger from the offline fixture.
    args = options(LIVE)
    args.policy = Policy(None, None, reserve_units=1, charge_units=1)
    app = trial_app(args)
    async with app.router.lifespan_context(app), guest(app) as http:
        http.headers["Origin"] = ORIGIN
        first = body(await http.get(QUOTA))
        assert first["limit"] is first["remaining"] is None
        assert first["provider"] == "deepseek" and first["lifetime_remaining"] == 50
        error(await send(http), 422, "INVALID_QUERY")
        offline.assert_not_called()
        for n in range(1, 50):
            body(await send(http, **CONSENT))
            if n in (3, 20, 21, 49):
                status = body(await http.get(QUOTA))
                assert status["remaining"] is None and status["budget_available"]
                assert status["lifetime_remaining"] == 50 - n
        key = uuid4()
        offline.side_effect = httpx.ReadTimeout("offline")
        error(await send(http, key, **CONSENT), 504, "ASSISTANT_TIMEOUT")
        error(await send(http, key, **CONSENT), 409, "REQUEST_UNCERTAIN")
        final = body(await http.get(QUOTA))
        assert final["pending"] == 1 and not final["budget_available"] and final["lifetime_remaining"] == 0
        error(await send(http, **CONSENT), 429, "BUDGET_EXHAUSTED")
        report = app.state.assistant_report.snapshot()
        assert report["ledger"]["charged_units"] == 49 and report["ledger"]["held_units"] == 1
        assert "50 / 50" in as_text(report) and "已暂停" in as_text(report)
    for next_args in (args, options(LIVE)):
        restarted = trial_app(next_args)
        async with restarted.router.lifespan_context(restarted), guest(restarted) as http:
            http.headers["Origin"] = ORIGIN
            status = body(await http.get(QUOTA))
            assert not status["budget_available"]
            if next_args is args:
                assert status["lifetime_remaining"] == 0 and status["remaining"] is None
            else:
                assert "lifetime_remaining" not in status and status["remaining"] == 3
            error(await send(http, **CONSENT), 429, "BUDGET_EXHAUSTED")
    assert offline.call_count == 50
