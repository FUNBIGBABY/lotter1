"""I12 acceptance must be offline by default and stop on any quality or cost discrepancy."""

import asyncio
import json
from unittest.mock import Mock

import pytest

from app import deepseek_budget, deepseek_trial
from tests import check_assistant_acceptance as acceptance
from tests.check_deepseek import offline
from tests.check_questions import CASES


def test_offline_checks_are_isolated_and_only_emit_aggregate_results(tmp_path, monkeypatch, capsys):
    key = Mock(side_effect=AssertionError("No credentials in the default path"))
    monkeypatch.setattr(deepseek_trial, "_key", key)
    path = tmp_path / "untouched.sqlite3"
    monkeypatch.setattr(deepseek_budget, "DB_PATH", path)
    summary = asyncio.run(acceptance.run())
    assert not path.exists() and not key.called
    assert set(summary) == {"offline_quality", "offline_recovery"}
    quality = summary["offline_quality"]
    assert quality["passed"] and quality["failure"] is None
    assert tuple(row["step"] for row in quality["checks"]) == acceptance.STEPS
    assert all(row["elapsed_ms"] > 0 for row in quality["checks"])
    assert quality["ledger_delta"] == dict(attempts=5, success=5, failed=0, pending=0, rejected=0,
                                           prompt_tokens=1500, completion_tokens=300, cached_tokens=500,
                                           estimated_micro_cny=5400, held_micro_cny=0)
    replay = summary["offline_recovery"]
    assert replay["passed"] and replay["provider_calls"] == 5
    assert (replay["estimated_micro_cny"], replay["held_micro_cny"]) == (2160, 8192)
    assert replay["reasons"]["INVALID_QUERY"] == 1
    assert capsys.readouterr().out == ""
    rendered = json.dumps(summary, ensure_ascii=False)
    for private in [*CASES.values(), "answer", "candidate", "context_id", "reference", "offline-transport"]:
        assert private not in rendered


def test_missing_lifetime_ledger_blocks_live_entry_before_any_credential_read(tmp_path, monkeypatch):
    path = tmp_path / "missing.sqlite3"
    key = Mock(side_effect=AssertionError("Missing ledger"))
    monkeypatch.setattr(deepseek_trial, "_key", key)
    monkeypatch.setattr(deepseek_budget, "DB_PATH", path)
    with pytest.raises(acceptance.CheckFailed, match="missing_ledger"):
        asyncio.run(acceptance.run(live=True))
    assert not path.exists() and not key.called


@pytest.mark.parametrize("answer, reason", [
    ("这十期共开出五次，不能预测下期。", "count"),
    ("红球02开出5次，不是4次。", "uncertainty"),
])
def test_quality_rejects_incomplete_answers_and_stops_without_retries(answer, reason):
    def wrong(request):
        if handler.call_count == 2:
            return acceptance.response(answer, None)
        return acceptance.fixture(request)

    handler = Mock(side_effect=wrong)
    with offline(handler):
        summary = asyncio.run(acceptance.quality())
    assert not summary["passed"] and summary["failure"] == reason
    assert handler.call_count == summary["ledger_delta"]["attempts"] == 2
    # A structurally valid answer still has a cost, even if it lacks the requested fact.
    assert summary["ledger_delta"]["success"] == 2 and len(summary["checks"]) == 1


def test_timeout_stops_before_next_case_and_fully_reserves_unsettled_usage():
    handler = Mock(side_effect=TimeoutError)
    with offline(handler):
        summary = asyncio.run(acceptance.quality())
    assert not summary["passed"] and summary["checks"] == []
    assert handler.call_count == summary["ledger_delta"]["pending"] == 1
    assert summary["ledger_delta"]["estimated_micro_cny"] == 0
    assert summary["ledger_delta"]["held_micro_cny"] == deepseek_budget.RESERVE_MICRO_CNY


def test_shared_activity_is_not_misattributed_to_the_fixed_questions():
    def concurrent(request):
        deepseek_budget.DeepSeekBudget().reserve()
        return acceptance.fixture(request)

    handler = Mock(side_effect=concurrent)
    with offline(handler):
        summary = asyncio.run(acceptance.quality())
    assert handler.call_count == 1 and not summary["passed"] and not summary["checks"]
    assert summary["failure"] == "concurrent_or_invalid"


@pytest.mark.parametrize("key, expected", [
    ("estimated_micro_cny", "cost"), ("held_micro_cny", "reservation"), ("success", "receipts"),
])
def test_any_inconsistent_ledger_delta_is_rejected(key, expected):
    with offline():
        start = deepseek_budget.DeepSeekBudget().snapshot()
        with pytest.raises(acceptance.CheckFailed, match=expected):
            acceptance.delta(start, start | {key: 1})
