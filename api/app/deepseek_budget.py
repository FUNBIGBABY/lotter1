"""Shared SQLite file and the original, limited I07-B trial budget."""

import os
import sqlite3
from collections.abc import Iterator
from contextlib import closing, contextmanager
from pathlib import Path
from tempfile import NamedTemporaryFile

DB_PATH = Path(__file__).resolve().parents[1] / "var" / "deepseek-i07b.sqlite3"
MAX_ATTEMPTS = 50
MAX_PROMPT_TOKENS = 2048
MAX_COMPLETION_TOKENS = 512
# Peak, uncached estimates in millionths of a yuan per token.
PROMPT_RATE = 2
COMPLETION_RATE = 8
RESERVE_MICRO_CNY = MAX_PROMPT_TOKENS * PROMPT_RATE + MAX_COMPLETION_TOKENS * COMPLETION_RATE
BUDGET_MICRO_CNY = MAX_ATTEMPTS * RESERVE_MICRO_CNY

_SCHEMA = """CREATE TABLE receipts (
    ticket INTEGER PRIMARY KEY AUTOINCREMENT CHECK (ticket BETWEEN 1 AND 50),
    status TEXT NOT NULL DEFAULT 'pending',
    prompt_tokens INTEGER,
    completion_tokens INTEGER,
    cached_tokens INTEGER
)"""

# The original table has no dates. Keep it byte-for-byte intact and validate
# both known layouts, including on trial-only entry points after migration.
_PERSONAL_SCHEMA = """CREATE TABLE personal_receipts (
    ticket INTEGER PRIMARY KEY AUTOINCREMENT CHECK (ticket > 0),
    day INTEGER NOT NULL CHECK (day BETWEEN 1 AND 3652059),
    task BLOB NOT NULL CHECK (length(task) = 32),
    mode TEXT NOT NULL CHECK (mode IN ('quick', 'smart', 'deep')),
    step INTEGER NOT NULL CHECK (step = 1 OR (step = 2 AND mode != 'quick')),
    prompt_cap INTEGER NOT NULL CHECK (prompt_cap > 0),
    completion_cap INTEGER NOT NULL CHECK (completion_cap > 0),
    prompt_rate INTEGER NOT NULL CHECK (prompt_rate > 0),
    completion_rate INTEGER NOT NULL CHECK (completion_rate > 0),
    status TEXT NOT NULL DEFAULT 'reserved',
    prompt_tokens INTEGER,
    completion_tokens INTEGER,
    cached_tokens INTEGER,
    hold INTEGER AS (prompt_cap * prompt_rate + completion_cap * completion_rate),
    cost INTEGER AS (prompt_tokens * prompt_rate + completion_tokens * completion_rate),
    UNIQUE (task, step),
    CHECK (
        (status IN ('reserved', 'cancelled', 'pending') AND prompt_tokens IS NULL
            AND completion_tokens IS NULL AND cached_tokens IS NULL)
        OR (prompt_tokens IS NOT NULL AND completion_tokens IS NOT NULL AND cached_tokens IS NOT NULL
            AND cached_tokens BETWEEN 0 AND prompt_tokens AND completion_tokens >= 0 AND (
                (status = 'rejected' AND prompt_tokens = 0 AND completion_tokens = 0)
                OR (status IN ('success', 'failed') AND prompt_tokens + completion_tokens > 0)
            ))
    )
) STRICT"""


class BudgetError(RuntimeError):
    def __init__(self, code: str):
        self.code = code
        super().__init__({
            "BUDGET_EXHAUSTED": "DeepSeek 本机试用次数或预算已达上限",
            "BUDGET_UNAVAILABLE": "DeepSeek 本机试用账本不可用，已暂停请求",
            "INVALID_SETTLEMENT": "DeepSeek 回执或用量无效",
        }[code])


def _initialize(path: Path, marker: Path) -> None:
    # Publish a complete database only if the target is absent. Concurrent
    # starters may prepare a file, but none can replace another's receipts.
    with NamedTemporaryFile(dir=path.parent, prefix="i07b-", delete=False) as tmp:
        candidate = Path(tmp.name)
    try:
        with closing(sqlite3.connect(candidate)) as db:
            db.execute(_SCHEMA)
        if marker.exists():
            return
        try:
            if os.name == "nt":
                candidate.rename(path)  # Windows rename refuses an existing destination.
            else:
                os.link(candidate, path)
        except FileExistsError:
            pass
    finally:
        candidate.unlink(missing_ok=True)


def _valid(status, prompt, completion, cached) -> bool:
    if any(type(n) is not int or not 0 <= n < 2**63 for n in (prompt, completion, cached)):
        return False
    if status == "rejected":
        return prompt == completion == cached == 0
    return status in ("success", "failed") and cached <= prompt and prompt + completion > 0


def _snapshot(db: sqlite3.Connection) -> dict:
    counts = dict(success=0, failed=0, rejected=0, pending=0)
    attempts = prompt = completion = cached = 0
    over_limit = False
    for ticket, status, p, c, hit in db.execute("SELECT * FROM receipts ORDER BY ticket"):
        attempts += 1
        if ticket != attempts or attempts > MAX_ATTEMPTS:
            raise BudgetError("BUDGET_UNAVAILABLE")
        if status == "pending" and (p, c, hit) == (None, None, None):
            counts["pending"] += 1
            continue
        if not _valid(status, p, c, hit):
            raise BudgetError("BUDGET_UNAVAILABLE")
        counts[status] += 1
        prompt += p
        completion += c
        cached += hit
        over_limit |= p > MAX_PROMPT_TOKENS or c > MAX_COMPLETION_TOKENS
    sequence = db.execute("SELECT seq FROM sqlite_sequence WHERE name='receipts'").fetchall()
    if sequence != ([(attempts,)] if attempts else []):
        raise BudgetError("BUDGET_UNAVAILABLE")
    estimated = prompt * PROMPT_RATE + completion * COMPLETION_RATE
    held = counts["pending"] * RESERVE_MICRO_CNY
    remaining = max(0, BUDGET_MICRO_CNY - estimated - held)
    return {
        **counts, "attempts": attempts, "remaining_attempts": MAX_ATTEMPTS - attempts,
        "max_attempts": MAX_ATTEMPTS, "budget_micro_cny": BUDGET_MICRO_CNY,
        "estimated_micro_cny": estimated, "held_micro_cny": held, "remaining_micro_cny": remaining,
        "prompt_tokens": prompt, "completion_tokens": completion, "cached_tokens": cached,
        "over_limit": over_limit,
        "can_reserve": not over_limit and attempts < MAX_ATTEMPTS and remaining >= RESERVE_MICRO_CNY,
    }


class DeepSeekBudget:
    def __init__(self):
        self._initialized = False

    @contextmanager
    def _transaction(self, *, write: bool) -> Iterator[sqlite3.Connection]:
        try:
            path = DB_PATH
            marker = path.with_suffix(path.suffix + ".initialized")
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            if path.resolve() != path or path.is_symlink() or marker.is_symlink():
                raise BudgetError("BUDGET_UNAVAILABLE")
            if not path.exists() and not self._initialized and not marker.exists():
                _initialize(path, marker)
            if not path.is_file():
                raise BudgetError("BUDGET_UNAVAILABLE")
            # Never let sqlite recreate or repair a missing schema in place.
            with closing(sqlite3.connect(path.as_uri() + "?mode=rw", uri=True, timeout=3)) as db, db:
                db.execute("PRAGMA trusted_schema=OFF")
                db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
                version, = db.execute("PRAGMA user_version").fetchone()
                schema = db.execute("SELECT sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY name").fetchall()
                expected = {0: [(_SCHEMA,)], 1: [(_PERSONAL_SCHEMA,), (_SCHEMA,)]}
                if schema != expected.get(version) or db.execute("PRAGMA quick_check(1)").fetchone() != ("ok",):
                    raise BudgetError("BUDGET_UNAVAILABLE")
                # Publish the marker before the first reservation can commit. A
                # pre-existing valid ledger acquires it without losing any rows.
                if not marker.exists():
                    try:
                        marker.touch(mode=0o600, exist_ok=False)
                    except FileExistsError:
                        pass
                if not marker.is_file():
                    raise BudgetError("BUDGET_UNAVAILABLE")
                self._initialized = True
                yield db
        except (OSError, sqlite3.Error):
            raise BudgetError("BUDGET_UNAVAILABLE") from None

    def reserve(self) -> int:
        """Commit one irreversible attempt before sending any request."""
        with self._transaction(write=True) as db:
            if not _snapshot(db)["can_reserve"]:
                raise BudgetError("BUDGET_EXHAUSTED")
            return db.execute("INSERT INTO receipts DEFAULT VALUES").lastrowid

    def settle(self, ticket: int, *, prompt_tokens: int, completion_tokens: int,
               cached_tokens: int = 0, status: str = "success") -> None:
        """Settle known usage once. Unknown outcomes keep their full reservation."""
        if (type(ticket) is not int or not 1 <= ticket <= MAX_ATTEMPTS or type(status) is not str
                or not _valid(status, prompt_tokens, completion_tokens, cached_tokens)):
            raise BudgetError("INVALID_SETTLEMENT")
        with self._transaction(write=True) as db:
            _snapshot(db)
            changed = db.execute("""
                UPDATE receipts SET status=?, prompt_tokens=?, completion_tokens=?, cached_tokens=?
                WHERE ticket=? AND status='pending'
            """, (status, prompt_tokens, completion_tokens, cached_tokens, ticket))
            if changed.rowcount != 1:
                raise BudgetError("INVALID_SETTLEMENT")

    def snapshot(self) -> dict:
        with self._transaction(write=False) as db:
            return _snapshot(db)
