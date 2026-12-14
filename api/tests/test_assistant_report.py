"""Operator-only counters and files. Never include user content or change admission."""

import argparse
import asyncio
import json
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta, timezone
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import pytest

from app.assistant_provider import local_adapter
from app.assistant_quota import MemoryLedger, Policy, QuotaService
from app.assistant_report import TrialReport, as_text, export_html
from app.assistant_runtime import AssistantRuntime
from app.assistant_trial import add_trial_options, operator_command, options, trial_app, trial_runtime, validate_trial
from app.main import create_app
from app.source import sample_feed
from tests.rehearse_assistant_faults import rehearse
from tests.test_assistant_metering import NOW, QUOTA, SUGGEST, body, check, error, guest, send


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.mark.anyio
async def test_ten_requests_cover_known_failures_unknown_cost_duplicate_and_restart_switch():
    report = await rehearse()
    assert report["http_process"]["average_ms"] >= 0
    assert report["enabled_now"]
    assert "模拟单位" in as_text(report) and "模型凭据失效" in as_text(report)


@pytest.mark.anyio
async def test_operator_scope_and_private_data_never_in_http_or_files(tmp_path, capsys):
    app = trial_app(options(["--enable", "--console"]))
    secret, key = "不要记录@example.invalid", uuid4()
    async with app.router.lifespan_context(app), guest(app) as http:
        assert (await http.post(QUOTA)).status_code == 405
        assert (await http.get(SUGGEST)).status_code == 405
        assert (await http.get("assistant/report")).status_code == 404
        assert (await http.post("assistant/ai-off")).status_code == 404
        error(await send(http), 409, "GUEST_REQUIRED")
        await check(http, 3)
        sent = body(await send(http, key, message=secret))
        error(await send(http, draft_version=-1), 422, "INVALID_QUERY")
        await check(http, 2)
        assert not operator_command(app, "report-other")
        assert operator_command(app, "report-json")
        raw = capsys.readouterr().out
        report = json.loads(raw)
        process = report["http_process"]
        assert (process["requests"], process["success"], process["failed"]) == (3, 1, 2)
        assert process["reasons"] == {"ACCESS": 1, "INVALID_QUERY": 1}
        assert report["ledger"]["charged_units"] == 1
        assert report["scope"] == "guest" and report["simulated"] is True
        template = Path(__file__).parents[1] / "app" / "assistant_report.html"
        folder = tmp_path / "app"
        folder.mkdir()
        (folder / template.name).write_bytes(template.read_bytes())
        with patch("app.assistant_report.__file__", str(folder / "assistant_report.py")):
            assert operator_command(app, "report-html " + report["day"])
            path = Path(capsys.readouterr().out.strip())
            assert path.parent == tmp_path / "var" / "reports"
            assert path != export_html(report)
            html = path.read_text(encoding="utf8")
        assert "本机模拟" in html and "身份或授权变化" in html and "default-src 'none'" in html
        assert "<script" not in html and "https://" not in html
        for token in (secret, str(key), sent["request_id"], *http.cookies.values(), "candidate", "draft_version"):
            assert token not in raw + html + as_text(report)
        assert await asyncio.to_thread(operator_command, app, "ai-off")
        assert not (await check(http, 2))["enabled"]
        assert await asyncio.to_thread(operator_command, app, "ai-on")
        assert (await check(http, 2))["enabled"]
    assert not hasattr(create_app(sample_feed("before")).state, "assistant_report")


def test_beijing_date_reconciliation_and_independent_process_counts():
    clock = NOW.astimezone(timezone.utc)
    meter = QuotaService(MemoryLedger(), clock=lambda: clock)
    runtime = AssistantRuntime(local_adapter())
    report = TrialReport(meter, runtime, conversations=True)
    key = uuid4()
    meter.reserve(bytes(32), key)
    assert report.snapshot()["ledger"]["reserved"] == 1
    clock += timedelta(minutes=1)
    report.record(504, 240, "ASSISTANT_TIMEOUT")
    meter.finish(bytes(32), key, "uncertain", None)
    old = report.snapshot(NOW.date())
    assert old["ledger"]["held_units"] == 2 and old["ledger"]["uncertain"] == 1
    assert not old["http_process"]["requests"]
    assert report.snapshot()["ledger"]["held_units"] == 0
    assert report.snapshot()["http_process"]["average_ms"] == 240
    meter.finish(bytes(32), key, "failed", 1)
    assert report.snapshot(NOW.date())["ledger"]["charged_units"] == 1
    other = TrialReport(meter, runtime, conversations=False)
    assert other.snapshot()["http_process"]["average_ms"] is None
    assert other.snapshot(NOW.date())["ledger"] == report.snapshot(NOW.date())["ledger"]
    for _ in range(8):
        clock += timedelta(days=1)
        report.record(200, 10, None)
    assert len(report._days) == 7
    with pytest.raises(ValueError):
        report.snapshot(NOW.date())
    with pytest.raises(ValueError):
        report.snapshot(clock.astimezone(NOW.tzinfo).date() + timedelta(days=1))


def test_concurrent_updates_are_bounded_and_only_keep_known_categories():
    app = trial_app(options(["--budget-units", "0"]))
    report = app.state.assistant_report
    with ThreadPoolExecutor(max_workers=4) as workers:
        list(workers.map(lambda i: report.record(503, i, f"secret-{i}"), range(500)))
    data = report.snapshot()
    assert data["http_process"] == dict(requests=500, success=0, failed=500, average_ms=249.5,
                                         reasons={"OTHER": 500})
    assert data["ledger"]["used_percent"] is None and not data["ledger"]["can_reserve"]
    assert "零预算" in as_text(data) and "secret-" not in json.dumps(data)


def test_missing_database_totals_cannot_report_zero_or_leak_an_exception(capsys):
    store = MemoryLedger()
    app = trial_app(options([]), store)
    app.state.assistant_report.record(503, 15, "QUOTA_UNAVAILABLE")
    with patch.object(store, "totals", side_effect=RuntimeError("private details")):
        assert operator_command(app, "report-json")
    output = capsys.readouterr().out
    data = json.loads(output)
    assert data["ledger"] is None and data["ledger_error"] == "QUOTA_UNAVAILABLE"
    assert data["http_process"]["reasons"] == {"QUOTA_UNAVAILABLE": 1}
    assert "无法核实账本" in as_text(data) and "private" not in output and "charged_units" not in output
    for command in ("report 2026-02-31", "report 20261214", "report-html ../../x", "report-json 1 2"):
        assert operator_command(app, command)
        assert "YYYY-MM-DD" in capsys.readouterr().out


@pytest.mark.anyio
@pytest.mark.parametrize("flag, status, code, category, charge", [
    ("--max-input-bytes", 503, "ASSISTANT_UNAVAILABLE", "INPUT_LIMIT", 0),
    ("--max-output-tokens", 502, "INVALID_SUGGESTION", "INVALID_SUGGESTION", 1),
])
async def test_limits_are_applied_by_trial_command(flag, status, code, category, charge):
    app = trial_app(options(["--enable", flag, "1"]))
    async with app.router.lifespan_context(app), guest(app) as http:
        await check(http, 3)
        error(await send(http), status, code)
        await check(http, 3)
        report = app.state.assistant_report.snapshot()
        assert report["ledger"]["charged_units"] == charge
        assert report["http_process"]["reasons"] == {category: 1}


@pytest.mark.parametrize("args", [["--max-input-bytes", "0"], ["--max-input-bytes", "4097"],
                                  ["--max-output-tokens", "0"], ["--max-output-tokens", "2049"],
                                  ["--api-key", "forbidden"], ["--model", "external"]])
def test_invalid_limits_and_external_flags_rejected(args):
    with pytest.raises(SystemExit):
        options(args)


def test_account_and_guest_trial_configure_limits_independently():
    parser = argparse.ArgumentParser()
    add_trial_options(parser, account=True)
    defaults = parser.parse_args([])
    validate_trial(parser, defaults)
    assert defaults.policy == Policy(guest_limit=20) and options([]).policy == Policy()
    custom = parser.parse_args(["--account-limit", "8", "--scenario", "key-invalid", "--budget-units", "9"])
    validate_trial(parser, custom)
    assert custom.policy == Policy(guest_limit=8, budget_units=9)
    assert trial_runtime(custom, enabled=True).enabled


@pytest.mark.anyio
async def test_busy_and_interrupted_requests_report_separate_costs():
    started = asyncio.Event()

    class Slow:
        async def generate(self, context):
            started.set()
            await asyncio.Event().wait()

    runtime = AssistantRuntime(Slow(), enabled=True, timeout_seconds=5)
    app = create_app(sample_feed("before"), assistant=runtime)
    async with app.router.lifespan_context(app), guest(app) as http:
        await check(http, 3)
        request = asyncio.create_task(send(http))
        await asyncio.wait_for(started.wait(), timeout=2)
        error(await send(http), 503, "ASSISTANT_BUSY")
        before = app.state.assistant_report.snapshot()
        assert before["ledger"]["reserved"] == 1 and before["ledger"]["failed"] == 1
        assert await asyncio.to_thread(operator_command, app, "ai-off")
        error(await request, 503, "ASSISTANT_DISABLED")
        await check(http, 2, pending=1)
        after = app.state.assistant_report.snapshot()
        assert after["http_process"]["reasons"] == {"ASSISTANT_BUSY": 1, "ASSISTANT_DISABLED": 1}
        assert after["ledger"]["uncertain"] == 1 and after["ledger"]["held_units"] == 2
        assert after["ledger"]["charged_units"] == 0


@pytest.mark.anyio
async def test_broken_clock_does_not_break_the_controlled_quota_error(capsys):
    meter = QuotaService(MemoryLedger(), clock=lambda: NOW)
    app = create_app(sample_feed("before"), assistant=AssistantRuntime(local_adapter(), enabled=True), quota=meter)
    async with app.router.lifespan_context(app), guest(app) as http:
        await check(http, 3)
        with patch.object(meter, "clock", side_effect=RuntimeError("private clock failure")):
            error(await send(http), 503, "QUOTA_UNAVAILABLE")
            assert operator_command(app, "report")
            assert "private" not in capsys.readouterr().out
        await check(http, 3)
