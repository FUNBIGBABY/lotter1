"""Personal DeepSeek costs in millionths of a yuan, by Beijing send date."""

import sqlite3
from collections.abc import Callable
from datetime import date, datetime
from hashlib import sha256

from .agent_modes import MODES
from .deepseek_budget import (
    COMPLETION_RATE, PROMPT_RATE, BudgetError, DeepSeekBudget, _PERSONAL_SCHEMA, _snapshot, _valid,
)
from .models import BEIJING


def _ticket(ticket: int) -> None:
    if type(ticket) is not int or not 0 < ticket < 2**63:
        raise BudgetError("INVALID_SETTLEMENT")


def _available(report: dict) -> int:
    spending = report["spending"]
    return min(spending["day_remaining"], spending["month_remaining"])


class PersonalBudget(DeepSeekBudget):
    """Reserve, mark sent, then settle once. Only unsent holds may be released."""

    def __init__(self, *, day_limit: int = 2_000_000, month_limit: int = 30_000_000,
                 clock: Callable[[], datetime] = lambda: datetime.now(BEIJING)):
        super().__init__()
        if any(type(n) is not int or not 0 <= n < 2**53 for n in (day_limit, month_limit)):
            raise ValueError("日预算和月预算须为非负安全整数")
        self.day_limit = day_limit
        self.month_limit = month_limit
        self._clock = clock

    def _today(self) -> date:
        instant = self._clock()
        if not isinstance(instant, datetime) or instant.utcoffset() is None:
            raise BudgetError("BUDGET_UNAVAILABLE")
        return instant.astimezone(BEIJING).date()

    def _report(self, db: sqlite3.Connection, today: date) -> dict:
        legacy = _snapshot(db)
        if db.execute("PRAGMA user_version").fetchone() == (0,):
            # Atomic with schema verification and the first personal operation.
            db.execute(_PERSONAL_SCHEMA)
            db.execute("PRAGMA user_version = 1")

        spending = {
            "legacy_attempts": legacy["attempts"], "legacy_estimated": legacy["estimated_micro_cny"],
            "legacy_held": legacy["held_micro_cny"], "day_limit": self.day_limit, "month_limit": self.month_limit,
            "day_attempts": 0, "month_attempts": 0, "day_estimated": 0, "month_estimated": 0,
        }
        counts = dict(success=0, failed=0, rejected=0, pending=0)
        attempts = held = estimated = prompt = completion = cached = rows = 0
        over_limit = legacy["over_limit"]
        # Bound Python work by states and periods, independent of ledger length.
        groups = db.execute("""
            SELECT status, day = ? AS today, day >= ? AS this_month, count(*), max(day),
                   sum(prompt_tokens), sum(completion_tokens), sum(cached_tokens),
                   sum(hold), sum(cost), max(prompt_tokens > prompt_cap OR completion_tokens > completion_cap)
            FROM personal_receipts GROUP BY status, today, this_month
        """, (today.toordinal(), today.replace(day=1).toordinal()))
        for status, daily, monthly, count, latest, p, c, hit, hold, cost, overrun in groups:
            if latest > today.toordinal():
                raise BudgetError("BUDGET_UNAVAILABLE")
            rows += count
            if status == "cancelled":
                continue
            if status in ("reserved", "pending"):
                counts["pending"] += count
                held += hold
                if status == "reserved":
                    continue
                cost = 0
            else:
                counts[status] += count
                prompt += p
                completion += c
                cached += hit
                over_limit |= bool(overrun)
                estimated += cost
            attempts += count
            for period, current in (("day", daily), ("month", monthly)):
                if current:
                    spending[period + "_attempts"] += count
                    spending[period + "_estimated"] += cost

        sequence = db.execute("SELECT seq FROM sqlite_sequence WHERE name='personal_receipts'").fetchall()
        if sequence != ([(rows,)] if rows else []) or db.execute(
                "SELECT coalesce(max(ticket), 0) FROM personal_receipts").fetchone() != (rows,):
            raise BudgetError("BUDGET_UNAVAILABLE")

        # Neither midnight nor an app restart is evidence that a timeout was free.
        spending["pending"] = counts["pending"] + legacy["pending"]
        for period in ("day", "month"):
            spending[period + "_held"] = held + spending["legacy_held"]
            remaining = spending[period + "_limit"] - spending[period + "_estimated"] - spending[period + "_held"]
            spending[period + "_remaining"] = max(0, remaining)
        report = {
            **counts, "attempts": attempts, "prompt_tokens": prompt, "completion_tokens": completion,
            "cached_tokens": cached, "estimated_micro_cny": estimated, "held_micro_cny": held,
            "over_limit": over_limit, "spending": spending,
        }
        report["can_reserve"] = not over_limit and _available(report) >= MODES["quick"].reserve_micro_cny
        return report

    def snapshot(self) -> dict:
        with self._transaction(write=True) as db:
            return self._report(db, self._today())

    def reserve(self, *, task_id: str, mode: str, step: int = 1, correction_after: int | None = None) -> int:
        if (type(task_id) is not str or not 1 <= len(task_id) <= 128 or not task_id.isascii()
                or type(mode) is not str or mode not in MODES or type(step) is not int
                or not 1 <= step <= MODES[mode].max_calls):
            raise BudgetError("BUDGET_EXHAUSTED")
        if correction_after is not None:
            _ticket(correction_after)
            if step != 2:
                raise BudgetError("BUDGET_EXHAUSTED")
        task = sha256(task_id.encode("ascii")).digest()
        config = MODES[mode]
        with self._transaction(write=True) as db:
            today = self._today()
            report = self._report(db, today)
            if not report["can_reserve"] or _available(report) < config.reserve_micro_cny:
                raise BudgetError("BUDGET_EXHAUSTED")
            # A tool follow-up requires success. A consented plan correction
            # instead binds to the exact settled failure from this request.
            # Neither path can reuse a step or follow an uncertain dispatch.
            prior = db.execute("""
                SELECT step, mode, status, cost, ticket
                FROM personal_receipts WHERE task=? ORDER BY step
            """, (task,)).fetchall()
            expected = "failed" if correction_after is not None else "success"
            if (len(prior) != step - 1 or any(row[:3] != (i, mode, expected) for i, row in enumerate(prior, 1))
                    or correction_after is not None and prior[0][4] != correction_after):
                raise BudgetError("BUDGET_EXHAUSTED")
            if sum(row[3] for row in prior) + config.reserve_micro_cny > config.task_micro_cny:
                raise BudgetError("BUDGET_EXHAUSTED")
            # Snapshot the caps and conservative rates. A future mode change
            # must never reprice old receipts or reduce an outstanding hold.
            return db.execute("""
                INSERT INTO personal_receipts (day, task, mode, step, prompt_cap, completion_cap,
                                               prompt_rate, completion_rate) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """, (today.toordinal(), task, mode, step, config.prompt_tokens, config.output_tokens,
                  PROMPT_RATE, COMPLETION_RATE)).lastrowid

    def mark_sent(self, ticket: int) -> None:
        """Commit the attempt immediately before dispatch. Unknown cost stays held."""
        _ticket(ticket)
        with self._transaction(write=True) as db:
            today = self._today()
            report = self._report(db, today)
            spending = report["spending"]
            if report["over_limit"] or any(spending[k + "_held"] + spending[k + "_estimated"] > spending[k + "_limit"]
                                           for k in ("day", "month")):
                raise BudgetError("BUDGET_EXHAUSTED")
            if db.execute("""
                UPDATE personal_receipts SET status='pending', day=? WHERE ticket=? AND status='reserved'
            """, (today.toordinal(), ticket)).rowcount != 1:
                raise BudgetError("INVALID_SETTLEMENT")

    def release(self, ticket: int) -> None:
        _ticket(ticket)
        with self._transaction(write=True) as db:
            if db.execute("""
                UPDATE personal_receipts SET status='cancelled' WHERE ticket=? AND status='reserved'
            """, (ticket,)).rowcount != 1:
                raise BudgetError("INVALID_SETTLEMENT")

    def settle(self, ticket: int, *, prompt_tokens: int, completion_tokens: int,
               cached_tokens: int = 0, status: str = "success") -> None:
        _ticket(ticket)
        if type(status) is not str or not _valid(status, prompt_tokens, completion_tokens, cached_tokens):
            raise BudgetError("INVALID_SETTLEMENT")
        # Accept known usage even after a clock rollback or a provider overrun.
        # The original send day and the actual token counts remain authoritative.
        with self._transaction(write=True) as db:
            if db.execute("""
                UPDATE personal_receipts SET status=?, prompt_tokens=?, completion_tokens=?, cached_tokens=?
                WHERE ticket=? AND status='pending'
            """, (status, prompt_tokens, completion_tokens, cached_tokens, ticket)).rowcount != 1:
                raise BudgetError("INVALID_SETTLEMENT")
