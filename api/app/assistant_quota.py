"""Daily receipts with optional trial limits. The provider's lifetime budget is separate."""

from collections.abc import Callable, Iterator
from contextlib import AbstractContextManager, contextmanager
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from threading import Lock
from typing import Protocol
from uuid import UUID

from .models import BEIJING
from .service import ApiError


@dataclass(frozen=True, slots=True)
class Policy:
    guest_limit: int | None = 3
    budget_units: int | None = 100
    reserve_units: int = 2
    charge_units: int = 1  # Fixture cost for any complete model response, even an invalid one.

    def __post_init__(self):
        # Only explicit personal mode removes both daily caps. Zero still stops admission.
        limits = () if self.guest_limit is None and self.budget_units is None else (self.guest_limit, self.budget_units)
        if any(type(n) is not int or not 0 <= n <= 2**53 - 1 for n in
               (*limits, self.reserve_units, self.charge_units)):
            raise ValueError("次数与预算须为非负安全整数")
        if not self.reserve_units or self.charge_units > self.reserve_units:
            raise ValueError("预占单位须为正数且足以覆盖单次模拟费用")


@dataclass(frozen=True, slots=True)
class Usage:
    limit: int | None
    remaining: int | None
    pending: int
    resets_at: datetime
    budget_available: bool


@dataclass(frozen=True, slots=True)
class DailyTotals:
    """All retained receipts for one Beijing reservation day, across subjects."""

    day: date
    success: int
    failed: int
    reserved: int
    uncertain: int
    charged_units: int
    held_units: int


class Transaction(Protocol):
    def state(self, request_id: UUID) -> str | None: ...
    def usage(self) -> tuple[int, int, int]: ...
    def insert(self, request_id: UUID, units: int, created_at: datetime, expires_at: datetime) -> None: ...
    def finish(self, request_id: UUID, state: str, charged_units: int | None) -> bool: ...
    def withhold(self, request_id: UUID) -> bool: ...
    def cleanup(self, now: datetime, limit: int) -> int: ...


class Ledger(Protocol):
    def transaction(self, subject: bytes, window: str) -> AbstractContextManager[Transaction]: ...
    def totals(self, day: date) -> DailyTotals: ...


@dataclass(slots=True)
class _Record:
    window: str
    reserved: int
    expires_at: datetime
    state: str = "reserved"
    charged: int | None = None


class _MemoryTransaction:
    def __init__(self, rows: dict[tuple[bytes, UUID], _Record], subject: bytes, window: str):
        self.rows, self.subject, self.window = rows, subject, window

    def state(self, request_id: UUID) -> str | None:
        row = self.rows.get((self.subject, request_id))
        return row.state if row else None

    def usage(self) -> tuple[int, int, int]:
        success = pending = units = 0
        for (subject, _), row in self.rows.items():
            if row.window != self.window:
                continue
            units += row.reserved if row.charged is None else row.charged
            if subject == self.subject:
                success += row.state == "success"
                pending += row.charged is None
        return success, pending, units

    def insert(self, request_id: UUID, units: int, created_at: datetime, expires_at: datetime) -> None:
        if len(self.rows) >= 10_000:
            raise RuntimeError("本机试用记录已满")
        self.rows[self.subject, request_id] = _Record(self.window, units, expires_at)

    def finish(self, request_id: UUID, state: str, charged_units: int | None) -> bool:
        row = self.rows.get((self.subject, request_id))
        if (not row or row.charged is not None or row.state == state
                or (charged_units is not None and charged_units > row.reserved)):
            return False
        row.state, row.charged = state, charged_units
        return True

    def withhold(self, request_id: UUID) -> bool:
        row = self.rows.get((self.subject, request_id))
        if not row or row.state != "success":
            return False
        row.state = "failed"
        return True

    def cleanup(self, now: datetime, limit: int) -> int:
        expired = []
        for key, row in self.rows.items():
            if row.charged is not None and row.expires_at <= now:
                expired.append(key)
                if len(expired) == limit:
                    break
        for key in expired:
            del self.rows[key]
        return len(expired)


class MemoryLedger:
    """Bounded single-process demo only. A restart discards the entire ledger."""

    def __init__(self):
        self._lock = Lock()
        self._rows: dict[tuple[bytes, UUID], _Record] = {}

    @contextmanager
    def transaction(self, subject: bytes, window: str) -> Iterator[_MemoryTransaction]:
        with self._lock:
            yield _MemoryTransaction(self._rows, subject, window)

    def totals(self, day: date) -> DailyTotals:
        window = day.isoformat()
        counts = dict(success=0, failed=0, reserved=0, uncertain=0)
        charged = held = 0
        with self._lock:
            for row in self._rows.values():
                if row.window != window:
                    continue
                counts[row.state] += 1
                if row.charged is None:
                    held += row.reserved
                else:
                    charged += row.charged
        return DailyTotals(day, charged_units=charged, held_units=held, **counts)


DUPLICATES = {
    "reserved": ("REQUEST_PENDING", "这次请求仍在处理中，请刷新额度"),
    "uncertain": ("REQUEST_UNCERTAIN", "这次请求的结果待核实，请勿重复发送"),
    "success": ("REQUEST_COMPLETED", "这次请求已完成，不会再次生成或计次"),
    "failed": ("REQUEST_FAILED", "这次请求已失败，重试请发起新请求"),
}


def unavailable() -> ApiError:
    return ApiError(503, "QUOTA_UNAVAILABLE", "暂时无法核实额度，请刷新额度。仍可手选与存图", True)


class QuotaService:
    def __init__(self, ledger: Ledger, policy: Policy = Policy(), *,
                 clock: Callable[[], datetime] = lambda: datetime.now(BEIJING)):
        self.ledger, self.policy, self.clock = ledger, policy, clock

    def _now(self) -> datetime:
        instant = self.clock()
        if instant.utcoffset() is None:
            raise ValueError("额度时钟缺少时区")
        return instant.astimezone(BEIJING)

    def today(self) -> date:
        try:
            return self._now().date()
        except Exception:
            raise unavailable() from None

    @contextmanager
    def _transaction(self, subject: bytes) -> Iterator[tuple[Transaction, datetime]]:
        if not isinstance(subject, bytes) or len(subject) != 32:
            raise ValueError("主体摘要须为 32 字节")
        try:
            # Lock contention can move admission past Beijing midnight.
            for _ in range(2):
                day = self._now().date()
                with self.ledger.transaction(subject, day.isoformat()) as tx:
                    now = self._now()
                    if now.date() != day:
                        continue
                    yield tx, now
                    return
            raise unavailable()
        except ApiError:
            raise
        except Exception:
            raise unavailable() from None

    def _usage(self, tx: Transaction, now: datetime) -> Usage:
        success, pending, units = tx.usage()
        limit = self.policy.guest_limit
        reset = now.replace(hour=0, minute=0, second=0, microsecond=0) + timedelta(days=1)
        budget = self.policy.budget_units
        return Usage(limit, None if limit is None else max(0, limit - success - pending), pending, reset,
                     budget is None or units + self.policy.reserve_units <= budget)

    def usage(self, subject: bytes) -> Usage:
        with self._transaction(subject) as (tx, now):
            return self._usage(tx, now)

    def totals(self, day: date | None = None) -> DailyTotals:
        if day is not None and type(day) is not date:
            raise ValueError("汇总须指定北京时间日期")
        try:
            return self.ledger.totals(day or self._now().date())
        except Exception:
            # An unmigrated or unavailable ledger cannot stand in for a zero-cost day.
            raise unavailable() from None

    def reserve(self, subject: bytes, key: UUID) -> None:
        # No model call inside this scope. All processes consult the budget
        # and this subject's window under the same transaction lock.
        with self._transaction(subject) as (tx, now):
            tx.cleanup(now, 32)
            previous = tx.state(key)
            if previous is not None:
                raise ApiError(409, *DUPLICATES[previous])
            if self.policy.guest_limit is not None:
                usage = self._usage(tx, now)
                if usage.remaining == 0:
                    raise ApiError(429, "QUOTA_EXHAUSTED", "今日可用次数已用完，仍可手选与存图")
                if not usage.budget_available:
                    raise ApiError(429, "BUDGET_EXHAUSTED", "今日试用预算不足，仍可手选与存图")
            tx.insert(key, self.policy.reserve_units, now, now + timedelta(days=7))

    def finish(self, subject: bytes, key: UUID, state: str, charged_units: int | None) -> bool:
        # Allow trusted reconciliation of uncertain entries, never a second
        # charge for a terminal entry. The row owns its original window/cap.
        if state == "uncertain":
            if charged_units is not None:
                raise ValueError("结果未明时不能填入费用")
        elif state not in ("success", "failed") or type(charged_units) is not int or charged_units < 0:
            raise ValueError("结算状态或费用无效")
        with self._transaction(subject) as (tx, _):
            return tx.finish(key, state, charged_units)

    def cleanup(self) -> int:
        with self._transaction(bytes(32)) as (tx, now):
            return tx.cleanup(now, 32)

    def withhold(self, subject: bytes, key: UUID) -> None:
        """Restore the guest slot only if the server suppressed a settled answer before sending."""
        with self._transaction(subject) as (tx, _):
            if not tx.withhold(key):
                raise unavailable()
