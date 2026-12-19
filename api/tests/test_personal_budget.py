"""AI04 budget migration and request accounting. Temporary SQLite files only."""

import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from dataclasses import replace
from datetime import datetime, timedelta, timezone

import pytest

from app import deepseek_budget
from app.agent_modes import MODES
from app.deepseek_budget import BudgetError, DeepSeekBudget
from app.personal_budget import PersonalBudget


@pytest.fixture(autouse=True)
def ledger(tmp_path, monkeypatch):
    path = tmp_path.resolve() / "trial.sqlite3"
    monkeypatch.setattr(deepseek_budget, "DB_PATH", path)
    return path


def send(meter, task="first", mode="quick", step=1):
    ticket = meter.reserve(task_id=task, mode=mode, step=step)
    meter.mark_sent(ticket)
    return ticket


def test_trial_history_stays_undated_and_its_limit_remains_separate(ledger):
    trial = DeepSeekBudget()
    trial.settle(trial.reserve(), prompt_tokens=20, completion_tokens=5, cached_tokens=10)
    unknown = trial.reserve()
    for _ in range(48):
        trial.settle(trial.reserve(), prompt_tokens=0, completion_tokens=0, status="rejected")
    before = trial.snapshot()
    personal = PersonalBudget()
    spending = personal.snapshot()["spending"]
    assert spending == {
        "legacy_attempts": 50, "legacy_held": 8192, "legacy_estimated": 80, "pending": 1,
        "day_limit": 2_000_000, "day_estimated": 0, "day_remaining": 2_000_000 - 8192,
        "day_held": 8192, "day_attempts": 0, "month_limit": 30_000_000, "month_estimated": 0,
        "month_remaining": 30_000_000 - 8192, "month_held": 8192, "month_attempts": 0,
    }
    personal.settle(send(personal, "id-no-raw-storage"), prompt_tokens=50, completion_tokens=5)
    assert DeepSeekBudget().snapshot() == before
    with pytest.raises(BudgetError, match="上限"):
        trial.reserve()
    trial.settle(unknown, prompt_tokens=5, completion_tokens=5)
    after = PersonalBudget().snapshot()["spending"]
    assert after["day_estimated"] == after["month_estimated"] == 140
    assert after["legacy_estimated"] == 130 and after["day_held"] == after["legacy_held"] == 0
    assert b"id-no-raw-storage" not in ledger.read_bytes()


def test_personal_attempts_continue_past_fifty_without_consuming_trial_slots():
    meter = PersonalBudget()
    for number in range(51):
        meter.settle(send(meter, str(number)), prompt_tokens=10, completion_tokens=5)
    usage = PersonalBudget().snapshot()["spending"]
    assert usage["day_attempts"] == usage["month_attempts"] == 51
    assert usage["day_estimated"] == usage["month_estimated"] == 51 * 60
    assert DeepSeekBudget().snapshot()["remaining_attempts"] == 50


@pytest.mark.parametrize("mode,held", [("quick", 16384), ("smart", 32768), ("deep", 57344)])
def test_cancel_before_send_and_never_release_sent_cost(mode, held):
    meter = PersonalBudget(day_limit=held)
    ticket = meter.reserve(task_id="cancel", mode=mode)
    spending = meter.snapshot()["spending"]
    assert spending["day_attempts"] == 0
    assert spending["day_remaining"] == 0 and spending["day_held"] == held
    with pytest.raises(BudgetError):
        meter.settle(ticket, prompt_tokens=10, completion_tokens=2)
    meter.release(ticket)
    with pytest.raises(BudgetError):
        meter.mark_sent(ticket)
    assert meter.snapshot()["spending"]["day_remaining"] == held
    ticket = send(meter, mode=mode)
    for forbidden in (meter.release, meter.mark_sent):
        with pytest.raises(BudgetError):
            forbidden(ticket)
    assert not meter.snapshot()["can_reserve"]
    with pytest.raises(BudgetError):
        meter.settle(ticket, prompt_tokens=1, completion_tokens=0, cached_tokens=2)
    assert PersonalBudget().snapshot()["spending"]["pending"] == 1
    meter.settle(ticket, prompt_tokens=20, completion_tokens=7, cached_tokens=20, status="failed")
    with pytest.raises(BudgetError):
        meter.settle(ticket, prompt_tokens=0, completion_tokens=0, status="rejected")
    after = meter.snapshot()["spending"]
    assert after["day_remaining"] == held - 96 and after["pending"] == 0 and after["day_attempts"] == 1


def test_beijing_rollover_and_late_receipt_use_actual_send_day():
    now = datetime(2026, 1, 30, 15, 59, tzinfo=timezone.utc)
    meter = PersonalBudget(clock=lambda: now)
    meter.settle(send(meter), prompt_tokens=10, completion_tokens=5)
    midnight = meter.reserve(task_id="across", mode="deep")
    now += timedelta(minutes=1)
    meter.mark_sent(midnight)
    usage = meter.snapshot()["spending"]
    assert usage["day_estimated"] == 0 and usage["month_estimated"] == 60
    assert usage["day_attempts"] == 1 and usage["month_attempts"] == 2
    later = send(meter, "late")
    now += timedelta(days=1)
    meter = PersonalBudget(clock=lambda: now)
    usage = meter.snapshot()["spending"]
    assert usage["day_estimated"] == usage["month_estimated"] == usage["month_attempts"] == 0
    assert usage["day_held"] == usage["month_held"] == 57344 + 16384
    meter.settle(later, prompt_tokens=1, completion_tokens=1)
    meter.settle(send(meter, "new-month"), prompt_tokens=100, completion_tokens=5)
    report = meter.snapshot()
    assert report["estimated_micro_cny"] == 310 and report["spending"]["month_estimated"] == 240
    assert report["spending"]["day_held"] == 57344 and report["spending"]["pending"] == 1
    now -= timedelta(days=1)
    with pytest.raises(BudgetError, match="不可用"):
        PersonalBudget(clock=lambda: now).reserve(task_id="rollback", mode="quick")


@pytest.mark.parametrize("period", ["day_limit", "month_limit"])
def test_simultaneous_requests_and_restart_share_tightest_limit(period):
    limits = {period: 2 * 16384}

    def reserve(index):
        try:
            return PersonalBudget(**limits).reserve(task_id=f"task-{index}", mode="quick")
        except BudgetError as exc:
            return exc.code

    with ThreadPoolExecutor(max_workers=5) as workers:
        outcomes = list(workers.map(reserve, range(12)))
    assert outcomes.count("BUDGET_EXHAUSTED") == 10
    assert not PersonalBudget(**limits).snapshot()["can_reserve"]


def test_each_step_has_one_authorization_and_a_stable_mode(monkeypatch):
    meter = PersonalBudget()
    ticket = send(meter, mode="smart")
    with pytest.raises(BudgetError):  # Unknown first attempt
        send(meter, mode="smart", step=2)
    meter.settle(ticket, prompt_tokens=10, completion_tokens=5)
    for mode, step in [("smart", 1), ("quick", 2), ("deep", 2), ("smart", 3)]:
        with pytest.raises(BudgetError):
            send(meter, mode=mode, step=step)
    smart = MODES["smart"]
    monkeypatch.setitem(MODES, "smart", replace(smart, task_micro_cny=60 + smart.reserve_micro_cny - 1))
    with pytest.raises(BudgetError):
        send(meter, mode="smart", step=2)
    monkeypatch.setitem(MODES, "smart", smart)
    final = send(meter, mode="smart", step=2)
    meter.settle(final, prompt_tokens=0, completion_tokens=0, status="rejected")
    assert meter.snapshot()["spending"]["day_attempts"] == 2
    assert meter.snapshot()["spending"]["day_estimated"] == 60


def test_correction_requires_its_own_settled_failure_and_can_be_reserved_once():
    meter = PersonalBudget()
    first = send(meter, mode="smart")
    other = send(meter, task="other", mode="smart")
    repair = dict(task_id="first", mode="smart", step=2, correction_after=first)
    with pytest.raises(BudgetError):  # Pending is not permission.
        meter.reserve(**repair)
    for ticket in (first, other):
        meter.settle(ticket, status="failed", prompt_tokens=200, completion_tokens=40)
    for invalid in [dict(correction_after=None), dict(correction_after=other), dict(correction_after=True),
                    dict(task_id="other"), dict(mode="deep"), dict(mode="quick"), dict(step=1)]:
        with pytest.raises(BudgetError):
            meter.reserve(**(repair | invalid))
    correction = meter.reserve(**repair)
    meter.release(correction)
    with pytest.raises(BudgetError):
        meter.reserve(**repair)
    assert meter.snapshot()["attempts"] == 2


@pytest.mark.parametrize("status", ["success", "rejected"])
def test_correction_never_replaces_an_ordinary_follow_up(status):
    meter = PersonalBudget()
    ticket = send(meter, mode="smart")
    tokens = 0 if status == "rejected" else 2
    meter.settle(ticket, status=status, prompt_tokens=tokens, completion_tokens=tokens)
    with pytest.raises(BudgetError):
        meter.reserve(task_id="first", mode="smart", step=2, correction_after=ticket)


def test_overrun_stays_visible_and_blocks_future_spending():
    meter = PersonalBudget()
    meter.settle(send(meter), prompt_tokens=100, completion_tokens=1025, status="failed")
    snapshot = meter.snapshot()
    assert snapshot["estimated_micro_cny"] == 8400 and not snapshot["can_reserve"]
    with pytest.raises(BudgetError):
        send(PersonalBudget(), "new-task", mode="deep")


def test_later_mode_changes_cannot_reprice_receipts_or_holds(monkeypatch):
    meter = PersonalBudget()
    meter.settle(send(meter), prompt_tokens=4096, completion_tokens=1024)
    pending = send(meter, "second")
    monkeypatch.setitem(MODES, "quick", replace(MODES["quick"], prompt_tokens=2048, output_tokens=512))
    restarted = PersonalBudget()
    report = restarted.snapshot()
    assert report["estimated_micro_cny"] == report["held_micro_cny"] == 16384
    assert report["can_reserve"] and not report["over_limit"]
    restarted.settle(pending, prompt_tokens=4000, completion_tokens=1000)
    assert restarted.snapshot()["can_reserve"]


@pytest.mark.parametrize("damage", [
    "DROP TABLE personal_receipts", "DELETE FROM personal_receipts", "PRAGMA user_version = 0",
    "DROP TABLE receipts", "UPDATE personal_receipts SET status='success'",
])
def test_missing_or_damaged_personal_ledger_never_regains_allowance(ledger, damage):
    send(PersonalBudget())
    with closing(sqlite3.connect(ledger)) as db, db:
        db.execute("PRAGMA ignore_check_constraints = ON")
        db.execute(damage)
    with pytest.raises(BudgetError, match="不可用"):
        send(PersonalBudget(), "again")
