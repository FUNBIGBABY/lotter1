"""I07-B lifetime limits using only temporary, synthetic SQLite receipts."""

import sqlite3
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from contextlib import closing
from multiprocessing import get_context
from unittest.mock import patch

import pytest

from app import deepseek_budget as budget
from app.deepseek_budget import BudgetError, DeepSeekBudget


@pytest.fixture(autouse=True)
def private_file(monkeypatch, tmp_path):
    monkeypatch.setattr(budget, "DB_PATH", tmp_path.resolve() / "trial.sqlite3")


def test_unknown_cost_survives_restart_and_known_cost_includes_cached_input():
    first = DeepSeekBudget()
    assert first.snapshot()["budget_micro_cny"] == 409600
    paid, failed, rejected, pending = (first.reserve() for _ in range(4))
    first.settle(paid, prompt_tokens=2048, completion_tokens=512, cached_tokens=2048)
    first.settle(failed, prompt_tokens=30, completion_tokens=5, status="failed")
    first.settle(rejected, prompt_tokens=0, completion_tokens=0, status="rejected")
    restarted = DeepSeekBudget()
    report = restarted.snapshot()
    assert report["success"] == report["failed"] == report["rejected"] == report["pending"] == 1
    assert report["attempts"] == 4 and report["remaining_attempts"] == 46
    assert report["prompt_tokens"] == 2078 and report["completion_tokens"] == 517
    assert report["cached_tokens"] == 2048
    assert report["estimated_micro_cny"] == 8192 + 100
    assert report["held_micro_cny"] == 8192
    assert report["remaining_micro_cny"] == 409600 - 8192 * 2 - 100
    restarted.settle(pending, prompt_tokens=12, completion_tokens=1)
    assert first.snapshot()["held_micro_cny"] == 0
    assert first.snapshot()["estimated_micro_cny"] == 8192 + 132
    with closing(sqlite3.connect(budget.DB_PATH)) as db:
        assert [col[1] for col in db.execute("PRAGMA table_info(receipts)")] == [
            "ticket", "status", "prompt_tokens", "completion_tokens", "cached_tokens"
        ]


def test_even_free_rejections_permanently_consume_attempts():
    meter = DeepSeekBudget()
    for _ in range(50):
        meter.settle(meter.reserve(), prompt_tokens=0, completion_tokens=0, status="rejected")
    assert meter.snapshot()["remaining_micro_cny"] == 409600
    assert meter.snapshot()["remaining_attempts"] == 0
    with pytest.raises(BudgetError) as exc:
        DeepSeekBudget().reserve()
    assert exc.value.code == "BUDGET_EXHAUSTED"


@pytest.mark.parametrize("prompt, completion", [(2049, 1), (1, 513), (204800, 1)])
def test_overrun_keeps_actual_estimate_and_stops_new_requests(prompt, completion):
    meter = DeepSeekBudget()
    meter.settle(meter.reserve(), prompt_tokens=prompt, completion_tokens=completion, status="failed")
    report = meter.snapshot()
    assert report["estimated_micro_cny"] == prompt * 2 + completion * 8
    assert report["remaining_micro_cny"] == max(0, 409600 - report["estimated_micro_cny"])
    assert report["over_limit"] and not report["can_reserve"]
    with pytest.raises(BudgetError) as exc:
        DeepSeekBudget().reserve()
    assert exc.value.code == "BUDGET_EXHAUSTED"


@pytest.mark.parametrize("bad", [
    {"ticket": True}, {"ticket": 0}, {"ticket": 2}, {"status": "unknown"},
    {"prompt_tokens": True}, {"prompt_tokens": 2**63}, {"completion_tokens": -1},
    {"completion_tokens": 0.5}, {"cached_tokens": 11}, {"cached_tokens": -1},
    {"status": "rejected"}, {"prompt_tokens": 0, "completion_tokens": 0},
])
def test_invalid_receipts_never_release_unknown_cost(bad):
    meter = DeepSeekBudget()
    args = dict(ticket=meter.reserve(), prompt_tokens=10, completion_tokens=2)
    with pytest.raises(BudgetError) as exc:
        meter.settle(**(args | bad))
    assert exc.value.code == "INVALID_SETTLEMENT"
    assert meter.snapshot()["held_micro_cny"] == 8192


def test_only_one_settlement_can_commit():
    ticket = DeepSeekBudget().reserve()

    def settle(_):
        try:
            DeepSeekBudget().settle(ticket, prompt_tokens=100, completion_tokens=5)
        except BudgetError as exc:
            return exc.code
        return "settled"

    with ThreadPoolExecutor(max_workers=4) as workers:
        outcomes = list(workers.map(settle, range(4)))
    assert sorted(outcomes) == ["INVALID_SETTLEMENT"] * 3 + ["settled"]
    assert DeepSeekBudget().snapshot()["estimated_micro_cny"] == 240


def _reserve_many(path):
    results = []
    with patch.object(budget, "DB_PATH", path):
        for _ in range(20):
            try:
                results.append(DeepSeekBudget().reserve())
            except BudgetError as exc:
                results.append(exc.code)
    return results


def test_concurrent_processes_share_one_lifetime_allowance():
    context = get_context("spawn")
    gate = context.Barrier(3, timeout=15)
    with ProcessPoolExecutor(max_workers=3, mp_context=context, initializer=gate.wait) as workers:
        groups = list(workers.map(_reserve_many, [budget.DB_PATH] * 3, timeout=30))
    results = [item for group in groups for item in group]
    assert sorted(n for n in results if isinstance(n, int)) == list(range(1, 51))
    assert results.count("BUDGET_EXHAUSTED") == 10
    report = DeepSeekBudget().snapshot()
    assert report["pending"] == report["attempts"] == 50
    assert report["held_micro_cny"] == 409600
    assert report["remaining_micro_cny"] == 0 and not report["can_reserve"]


@pytest.mark.parametrize("contents", [b"", b"not a sqlite file"])
def test_damaged_file_cannot_restart_the_allowance(contents):
    budget.DB_PATH.write_bytes(contents)
    with pytest.raises(BudgetError) as exc:
        DeepSeekBudget().reserve()
    assert exc.value.code == "BUDGET_UNAVAILABLE"
    assert budget.DB_PATH.read_bytes() == contents


def test_missing_database_stays_missing_even_after_restart_or_marker_loss():
    meter = DeepSeekBudget()
    meter.reserve()
    marker = budget.DB_PATH.with_suffix(".sqlite3.initialized")
    assert marker.is_file()
    budget.DB_PATH.rename(budget.DB_PATH.with_suffix(".moved"))
    for instance in (meter, DeepSeekBudget()):
        with pytest.raises(BudgetError) as exc:
            instance.reserve()
        assert exc.value.code == "BUDGET_UNAVAILABLE"
        assert not budget.DB_PATH.exists()
    marker.unlink()
    with pytest.raises(BudgetError) as exc:
        meter.reserve()
    assert exc.value.code == "BUDGET_UNAVAILABLE"
    assert not budget.DB_PATH.exists()


def test_existing_valid_ledger_gains_missing_marker_without_reset():
    meter = DeepSeekBudget()
    meter.reserve()
    marker = budget.DB_PATH.with_suffix(".sqlite3.initialized")
    marker.unlink()
    restarted = DeepSeekBudget()
    assert restarted.snapshot()["pending"] == 1
    assert marker.is_file()
    assert restarted.reserve() == 2


@pytest.mark.parametrize("damage", [
    "DROP TABLE receipts", "DELETE FROM receipts WHERE ticket=1", "DELETE FROM receipts WHERE ticket=2",
    "UPDATE receipts SET status='unknown'", "UPDATE receipts SET cached_tokens=1",
])
def test_missing_or_malformed_receipts_stop_accounting(damage):
    meter = DeepSeekBudget()
    meter.reserve()
    meter.reserve()
    with closing(sqlite3.connect(budget.DB_PATH)) as db, db:
        db.execute(damage)
    with pytest.raises(BudgetError) as exc:
        DeepSeekBudget().reserve()
    assert exc.value.code == "BUDGET_UNAVAILABLE"
