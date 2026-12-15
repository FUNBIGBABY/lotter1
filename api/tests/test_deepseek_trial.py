"""Offline opt-in checks with ASGI, synthetic keys, MockTransport and disposable budgets."""

import argparse
import json
from datetime import timedelta
from pathlib import Path
from unittest.mock import Mock
from uuid import uuid4

import httpx
import pytest

from app import assistant_report, deepseek_budget, deepseek_trial
from app.assistant_models import SuggestionContext
from app.assistant_report import as_text, export_html
from app.assistant_runtime import Unbilled
from app.assistant_trial import add_trial_options, operator_command, options, trial_app, trial_runtime, validate_trial
from app.deepseek_budget import DeepSeekBudget
from app.deepseek_transport import MODEL
from tests.test_assistant_metering import QUOTA, REQUEST, SUGGEST, body, error, guest, send

LIVE = ["--enable", "--deepseek"]
ORIGIN = "http://127.0.0.1:8011"
CONSENT = {"provider_consent": "deepseek"}
FAKE_KEY = "offline-credential-fixture"


@pytest.fixture
def anyio_backend():
    return "asyncio"


def successful(request):
    payload = json.loads(request.content)
    data = json.loads(payload["messages"][-1]["content"])
    result = dict(statistics=data["statistics"], candidate=dict(reds=[1, 2, 3, 4, 5, 6], blue=7))
    return httpx.Response(200, json={
        "model": MODEL, "usage": {"prompt_tokens": 200, "completion_tokens": 50, "prompt_cache_hit_tokens": 100},
        "choices": [{"finish_reason": "stop", "message": {"role": "assistant", "content": json.dumps(result)}}],
    })


@pytest.fixture(autouse=True)
def offline(monkeypatch, tmp_path):
    monkeypatch.setattr(deepseek_budget, "DB_PATH", tmp_path.resolve() / "trial.sqlite3")
    monkeypatch.setattr(deepseek_trial, "_key", Mock(return_value=FAKE_KEY))
    provider = Mock(side_effect=successful)
    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request",
                        lambda *_: pytest.fail("Network transport is disabled"))
    monkeypatch.setattr(httpx, "AsyncHTTPTransport", lambda **_: httpx.MockTransport(provider))
    return provider


@pytest.mark.parametrize("args", [
    ["--deepseek"], [*LIVE, "--max-concurrency", "2"], [*LIVE, "--timeout-seconds", "5"],
    [*LIVE, "--max-input-bytes", "1025"], [*LIVE, "--max-output-tokens", "513"],
    [*LIVE, "--budget-units", "200"], [*LIVE, "--scenario", "invalid"], [*LIVE, "--api-key", FAKE_KEY],
])
def test_paid_mode_requires_explicit_enable_and_fixed_safeguards(args):
    with pytest.raises(SystemExit) as exc:
        options(args)
    assert exc.value.code == 2
    deepseek_trial._key.assert_not_called()
    assert not deepseek_budget.DB_PATH.exists()


def test_cli_separates_daily_admission_from_lifetime_budget_and_requires_write_stage():
    args = options([*LIVE, "--max-output-tokens", "256"])
    assert args.console and args.timeout_seconds == 20 and args.max_output_tokens == 256
    assert args.policy.guest_limit == 3 and args.policy.budget_units == 50
    assert args.policy.reserve_units == args.policy.charge_units == 1
    parser = argparse.ArgumentParser()
    add_trial_options(parser, account=True)
    for chats, stage in ((False, "write"), (True, "off"), (True, "read")):
        args = parser.parse_args(["--deepseek"])
        args.conversations, args.stage = chats, stage
        with pytest.raises(SystemExit):
            validate_trial(parser, args)
    args = parser.parse_args(["--deepseek"])
    args.conversations, args.stage = True, "write"
    validate_trial(parser, args)
    assert args.policy.guest_limit == 20 and args.policy.budget_units == 50
    deepseek_trial._key.assert_not_called()


@pytest.mark.anyio
async def test_full_chinese_question_fits_default_caps_and_respects_explicit_reduction(offline):
    # Maximum lock and exclusion lists, 100 verified draws, 256 Chinese characters.
    ctx = SuggestionContext("ask", 99, tuple(range(28, 34)), 16, tuple(range(1, 28)), tuple(range(1, 16)),
                            100, (18,) * 32 + (24,), (6,) * 15 + (10,), question="走势" * 128)
    runtime = trial_runtime(options([*LIVE, "--max-input-bytes", "1024"]), enabled=True)
    with pytest.raises(Unbilled) as caught:
        await runtime.generate(ctx)
    assert caught.value.report_reason == "INPUT_LIMIT"
    offline.assert_not_called()
    assert runtime.deepseek_budget.snapshot()["attempts"] == 0

    raw = {"answer": "本次按所选范围统计。", "candidate": None}
    offline.side_effect = lambda _: httpx.Response(200, json={
        "model": MODEL, "usage": {"prompt_tokens": 500, "completion_tokens": 50},
        "choices": [{"finish_reason": "stop", "message": {"role": "assistant", "content": json.dumps(raw)}}],
    })
    runtime = trial_runtime(options(LIVE), enabled=True)
    assert await runtime.generate(ctx) == raw | {"statistics": ctx.frequencies().model_dump()}
    offline.assert_called_once()
    assert runtime.deepseek_budget.snapshot()["success"] == 1


def test_startup_fails_before_transport_on_missing_key_or_broken_database(offline):
    deepseek_trial._key.side_effect = SystemExit("missing")
    with pytest.raises(SystemExit, match="missing"):
        trial_app(options(LIVE))
    assert not deepseek_budget.DB_PATH.exists()
    deepseek_trial._key.side_effect = None
    deepseek_budget.DB_PATH.write_bytes(b"broken")
    with pytest.raises(SystemExit, match="试用账本不可用"):
        trial_app(options(LIVE))
    assert deepseek_budget.DB_PATH.read_bytes() == b"broken"
    offline.assert_not_called()


@pytest.mark.anyio
async def test_consent_origin_and_mode_are_rechecked_before_spending(offline):
    app = trial_app(options(["--enable"]))
    async with app.router.lifespan_context(app), guest(app) as http:
        assert "provider" not in body(await http.get(QUOTA))
        http.headers["Origin"] = ORIGIN
        error(await send(http, **CONSENT), 422, "INVALID_QUERY")
    deepseek_trial._key.assert_not_called()
    assert not deepseek_budget.DB_PATH.exists()
    app = trial_app(options(LIVE))
    async with app.router.lifespan_context(app), guest(app) as http:
        quota = body(await http.get(QUOTA))
        assert quota["provider"] == "deepseek" and quota["budget_available"]
        error(await send(http, **CONSENT), 422, "INVALID_QUERY")
        http.headers["Origin"] = ORIGIN + "0"
        error(await send(http, **CONSENT), 422, "INVALID_QUERY")
        http.headers["Origin"] = ORIGIN
        error(await send(http), 422, "INVALID_QUERY")
        error(await send(http, **CONSENT, message="private"), 422, "INVALID_QUERY")
        duplicate = [("Origin", ORIGIN), ("Origin", ORIGIN), ("Idempotency-Key", str(uuid4()))]
        error(await http.post(SUGGEST, json=REQUEST | CONSENT, headers=duplicate), 422, "INVALID_QUERY")
        assert app.state.assistant_report.snapshot()["ledger"]["failed"] == 0
        assert DeepSeekBudget().snapshot()["attempts"] == 0
        offline.assert_not_called()


@pytest.mark.anyio
async def test_complete_request_reports_scoped_daily_and_lifetime_usage_privately(
        offline, tmp_path, monkeypatch, capsys, caplog):
    caplog.set_level("INFO", logger="app.assistant_http")
    app = trial_app(options(LIVE))
    key = uuid4()
    async with app.router.lifespan_context(app), guest(app) as http:
        http.headers["Origin"] = ORIGIN
        await http.get(QUOTA)
        reply = body(await send(http, key, **CONSENT))
        assert not reply["simulated"] and reply["candidate"]["blue"] == 7
        error(await send(http, key, **CONSENT), 409, "REQUEST_COMPLETED")
        error(await send(http), 422, "INVALID_QUERY")
        assert body(await http.get(QUOTA))["remaining"] == 2
        offline.assert_called_once()
        capsys.readouterr()
        assert operator_command(app, "report-json")
        raw = capsys.readouterr().out
        report = json.loads(raw)
        assert not report["simulated"] and report["ledger"]["charged_units"] == 1
        life = report["deepseek_lifetime"]
        assert life["attempts"] == life["success"] == 1
        assert life["estimated_micro_cny"] == 800 and life["cached_tokens"] == 100
        yesterday = app.state.assistant_report._meter.today() - timedelta(days=1)
        previous = app.state.assistant_report.snapshot(yesterday)
        assert previous["ledger"]["success"] == 0 and previous["deepseek_lifetime"] == life
        template = Path(assistant_report.__file__).with_name("assistant_report.html")
        folder = tmp_path / "app"
        folder.mkdir()
        (folder / template.name).write_bytes(template.read_bytes())
        monkeypatch.setattr(assistant_report, "__file__", str(folder / "assistant_report.py"))
        html = export_html(report).read_text(encoding="utf8")
        for output in (as_text(report), html):
            assert "DeepSeek" in output and "1 / 50" in output and "¥0.000800" in output
            assert "模拟单位" not in output
        # Server-generated trace IDs are intentional in the HTTP log only.
        assert reply["request_id"] in caplog.text
        assert reply["request_id"] not in raw + html + as_text(report)
        for private in (FAKE_KEY, str(key), *http.cookies.values(), "candidate"):
            assert private not in raw + html + as_text(report) + caplog.text


@pytest.mark.anyio
@pytest.mark.parametrize("provider_status, category, pending", [
    (401, "PROVIDER_AUTH", 0), (402, "PROVIDER_BALANCE", 0), (503, "ASSISTANT_UNAVAILABLE", 1),
])
async def test_confirmed_rejections_and_unknown_outcomes_consume_one_attempt(offline, provider_status, category, pending):
    offline.side_effect = lambda _: httpx.Response(provider_status, text="private error")
    app = trial_app(options(LIVE))
    async with app.router.lifespan_context(app), guest(app) as http:
        http.headers["Origin"] = ORIGIN
        await http.get(QUOTA)
        response = await send(http, **CONSENT)
        error(response, 503, "ASSISTANT_UNAVAILABLE")
        assert "private error" not in response.text
        report = app.state.assistant_report.snapshot()
        assert report["http_process"]["reasons"] == {category: 1}
        life = report["deepseek_lifetime"]
        assert life["attempts"] == 1 and life["held_micro_cny"] == pending * 8192
        assert life["estimated_micro_cny"] == 0 and life["rejected"] == 1 - pending
        assert report["ledger"]["uncertain"] == pending
        assert body(await http.get(QUOTA))["remaining"] == 3 - pending
        offline.assert_called_once()


@pytest.mark.anyio
async def test_timeout_on_last_attempt_blocks_new_sessions_and_retries(offline):
    meter = DeepSeekBudget()
    for _ in range(49):
        meter.reserve()
    offline.side_effect = httpx.ReadTimeout("offline")
    app = trial_app(options(LIVE))
    async with app.router.lifespan_context(app), guest(app) as http:
        http.headers["Origin"] = ORIGIN
        assert body(await http.get(QUOTA))["budget_available"]
        error(await send(http, **CONSENT), 504, "ASSISTANT_TIMEOUT")
        assert not body(await http.get(QUOTA))["budget_available"]
    restarted = trial_app(options(LIVE))
    async with restarted.router.lifespan_context(restarted), guest(restarted) as http:
        http.headers["Origin"] = ORIGIN
        quota = body(await http.get(QUOTA))
        assert quota["remaining"] == 3 and not quota["budget_available"]
        error(await send(http, **CONSENT), 429, "BUDGET_EXHAUSTED")
        assert body(await http.get(QUOTA))["remaining"] == 3
        assert meter.snapshot()["held_micro_cny"] == 409600
        offline.assert_called_once()


@pytest.mark.anyio
async def test_lost_budget_pauses_an_existing_trial_and_reports_unknown_cost(offline):
    app = trial_app(options(LIVE))
    async with app.router.lifespan_context(app), guest(app) as http:
        http.headers["Origin"] = ORIGIN
        await http.get(QUOTA)
        deepseek_budget.DB_PATH.rename(deepseek_budget.DB_PATH.with_suffix(".moved"))
        error(await http.get(QUOTA), 503, "QUOTA_UNAVAILABLE")
        error(await send(http, **CONSENT), 503, "QUOTA_UNAVAILABLE")
        report = app.state.assistant_report.snapshot()
        assert report["deepseek_lifetime"] is None and "已暂停发送" in as_text(report)
        assert report["ledger"]["charged_units"] == 0
        offline.assert_not_called()
