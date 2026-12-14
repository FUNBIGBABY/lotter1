"""I02 policy, daily windows, reconciliation, and bounded cleanup."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from threading import Barrier
from uuid import uuid4

import pytest

from app.assistant_http import Guests
from app.assistant_quota import MemoryLedger, Policy, QuotaService
from app.assistant_trial import options, trial_app
from app.models import BEIJING
from app.service import ApiError

A, B = b"a" * 32, b"b" * 32
MIDNIGHT = datetime(2026, 12, 15, tzinfo=BEIJING)


def refused(service, user, key, code):
    with pytest.raises(ApiError) as caught:
        service.reserve(user, key)
    assert caught.value.problem.code == code


@pytest.mark.parametrize("settings", [
    {"guest_limit": True}, {"guest_limit": -1}, {"budget_units": 2**53}, {"budget_units": -1},
    {"charge_units": 0.5}, {"charge_units": -1}, {"charge_units": 3}, {"reserve_units": 0},
])
def test_invalid_policy_fails_before_accepting_any_calls(settings):
    with pytest.raises(ValueError):
        Policy(**settings)


@pytest.mark.parametrize("args", [
    ["--guest-limit", "-1"], ["--budget-units", "-1"], ["--reserve-units", "0"],
    ["--charge-units", "3"], ["--charge-units", "1.1"],
])
def test_invalid_cli_policy(args):
    with pytest.raises(SystemExit) as exc:
        options(args)
    assert exc.value.code == 2


def test_missing_pg_setup_or_bad_secret_never_falls_back_to_an_empty_demo():
    with pytest.raises(ValueError):
        trial_app(options(["--enable", "--postgres"]))
    with pytest.raises(ValueError):
        Guests(b"x" * 31)
    with pytest.raises(ValueError):
        QuotaService(MemoryLedger()).usage(b"not-a-mac")


def test_zero_limits_are_explicit_stops():
    service = QuotaService(MemoryLedger(), Policy(budget_units=0))
    assert not service.usage(A).budget_available
    refused(service, A, uuid4(), "BUDGET_EXHAUSTED")
    refused(QuotaService(MemoryLedger(), Policy(guest_limit=0)), A, uuid4(), "QUOTA_EXHAUSTED")


def test_beijing_midnight_while_waiting_for_lock_moves_new_request_to_new_window():
    before = (MIDNIGHT - timedelta(seconds=1)).astimezone(timezone.utc)
    after = MIDNIGHT.astimezone(timezone.utc)
    timestamps = iter([before, after])
    service = QuotaService(MemoryLedger(), Policy(guest_limit=1), clock=lambda: next(timestamps, after))
    key = uuid4()
    service.reserve(A, key)
    usage = service.usage(A)
    assert (usage.pending, usage.remaining, usage.resets_at) == (1, 0, MIDNIGHT + timedelta(days=1))
    assert service.finish(A, key, "success", 1)
    refused(service, A, uuid4(), "QUOTA_EXHAUSTED")


def test_uncertain_cost_stays_in_original_window_even_after_midnight_or_policy_change():
    now = MIDNIGHT - timedelta(seconds=1)
    ledger = MemoryLedger()
    service = QuotaService(ledger, Policy(guest_limit=1, budget_units=2), clock=lambda: now)
    key = uuid4()
    service.reserve(A, key)
    assert service.finish(A, key, "uncertain", None)
    assert not service.finish(A, key, "uncertain", None)
    assert not service.finish(B, key, "failed", 0)
    assert service.usage(A).pending == 1 and not service.usage(B).budget_available
    now = MIDNIGHT
    new = QuotaService(ledger, Policy(guest_limit=1, budget_units=1, reserve_units=1), clock=lambda: now)
    assert new.usage(A).remaining == 1 and new.usage(B).budget_available
    refused(new, A, key, "REQUEST_UNCERTAIN")
    assert not new.finish(A, key, "failed", 3)
    assert new.finish(A, key, "failed", 2)
    assert not new.finish(A, key, "success", 1)
    refused(new, A, key, "REQUEST_FAILED")
    new.reserve(A, uuid4())
    assert new.usage(A).remaining == 0 and not new.usage(B).budget_available


@pytest.mark.parametrize("state, cost", [
    ("uncertain", 0), ("reserved", None), ("failed", None), ("success", -1), ("success", True),
])
def test_invalid_transitions_keep_both_holds(state, cost):
    service = QuotaService(MemoryLedger(), Policy(budget_units=2))
    key = uuid4()
    service.reserve(A, key)
    with pytest.raises(ValueError):
        service.finish(A, key, state, cost)
    assert service.usage(A).pending == 1 and not service.usage(B).budget_available


def test_cleanup_retains_unresolved_requests_and_removes_final_states_in_small_batches():
    now = MIDNIGHT
    service = QuotaService(MemoryLedger(), Policy(guest_limit=50), clock=lambda: now)
    one, two = uuid4(), uuid4()
    for index in range(35):
        key = uuid4()
        service.reserve(A, key)
        assert service.finish(A, key, "success" if index % 2 else "failed", 1)
    service.reserve(A, one)
    service.reserve(B, two)
    assert service.finish(B, two, "uncertain", None)
    now += timedelta(days=7, seconds=-1)
    assert service.cleanup() == 0
    now += timedelta(seconds=1)
    assert [service.cleanup() for _ in range(3)] == [32, 3, 0]
    refused(service, A, one, "REQUEST_PENDING")
    refused(service, B, two, "REQUEST_UNCERTAIN")


@pytest.mark.parametrize("contention, expected", [
    ("same-key", "REQUEST_PENDING"), ("same-user", "QUOTA_EXHAUSTED"), ("budget", "BUDGET_EXHAUSTED"),
])
def test_parallel_admission_never_exceeds_a_single_slot(contention, expected):
    ledger = MemoryLedger()
    gate = Barrier(8, timeout=10)
    shared = uuid4()

    def submit(index):
        service = QuotaService(ledger, Policy(guest_limit=1, budget_units=2))
        subject = bytes([index]) * 32 if contention == "budget" else A
        gate.wait()
        try:
            service.reserve(subject, shared if contention == "same-key" else uuid4())
        except ApiError as error:
            return error.problem.code
        return "ok"

    with ThreadPoolExecutor(max_workers=8) as pool:
        outcomes = list(pool.map(submit, range(8)))
    assert outcomes.count("ok") == 1 and outcomes.count(expected) == 7
