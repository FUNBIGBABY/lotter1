"""One-shot, local-only draw synchronization. Run python -m app.sync --help."""

import argparse
import hashlib
import json
import stat
import sys
import time
from contextlib import nullcontext
from datetime import date, datetime
from pathlib import Path

from pydantic import ValidationError

from .draw_calendar import scheduled_check
from .ingest import Approval, Batch, Calendar, reconcile
from .models import BEIJING
from .publication import BusyError, exclusive, publish, read_current

MAX_BYTES = 16 * 1024 * 1024


def read_input(path: Path, sleep=time.sleep) -> tuple[Batch, str, int]:
    # The provider hands off a complete local file. Retry I/O, never bad data.
    for attempt in range(1, 4):
        try:
            if not stat.S_ISREG(path.stat().st_mode):
                raise ValueError("输入必须是普通文件")
            with path.open("rb") as stream:
                data = stream.read(MAX_BYTES + 1)
        except OSError:
            if attempt == 3:
                raise
            sleep(2 ** (attempt - 1))
            continue
        if len(data) > MAX_BYTES:
            raise ValueError("输入超过 16 MiB")
        return Batch.model_validate_json(data), hashlib.sha256(data).hexdigest(), attempt


def synchronize(path: Path, store: Path, *, check: bool = False, scheduled: bool = False,
                calendar: Calendar = Calendar(), approval: Approval | None = None,
                clock=lambda: datetime.now(BEIJING)) -> dict:
    if scheduled and approval:
        raise ValueError("定时任务不能代替人工复核")
    if scheduled and not scheduled_check(clock(), extra=calendar.extra, cancelled=calendar.cancelled):
        return {"status": "skipped", "reason": "outside_window"}

    # Readers follow one manifest. A dry run never creates the directory or claims a lock.
    with (nullcontext() if check else exclusive(store)):
        current = read_current(store)
        batch, digest, attempts = read_input(path)
        now = clock()
        candidate, events = reconcile(current, batch, now, digest, calendar, approval)
        changed = not current or candidate.generation != current.generation
        result = dict(status="unchanged", generation=candidate.generation,
                      checked_at=now.isoformat(), observed_at=batch.observed_at.isoformat(),
                      input_sha256=digest, attempts=attempts, events=events)
        if approval:
            result["approval"] = {"code": approval.code, "reason": approval.reason}
        if changed:
            if check:
                result["status"] = "would_publish"
            else:
                publish(store, candidate)
                result["status"] = "published"
        return result


def arguments(argv):
    parser = argparse.ArgumentParser(description="拾彩开奖批次校验与发布")
    parser.add_argument("--input", required=True, type=Path, help="本地 JSON 批次")
    parser.add_argument("--store", required=True, type=Path, help="快照发布目录")
    parser.add_argument("--check", action="store_true", help="只校验并预览变更，不写文件")
    parser.add_argument("--scheduled", action="store_true", help="仅在北京时间检查窗口执行")
    parser.add_argument("--extra-day", type=date.fromisoformat, action="append", default=[], help="公告增开日期")
    parser.add_argument("--cancel-day", type=date.fromisoformat, action="append", default=[], help="公告停开日期")
    parser.add_argument("--approve", help="人工复核的期号")
    parser.add_argument("--expected-generation", type=int, help="复核所依据的当前发布版本")
    parser.add_argument("--reason", help="复核依据")
    return parser.parse_args(argv)


def main(argv=None) -> int:
    args = arguments(argv)
    try:
        approval = None
        if any(arg is not None for arg in (args.approve, args.expected_generation, args.reason)):
            if not (args.approve and args.expected_generation and args.reason):
                raise ValueError("复核须同时给出期号、当前发布版本和依据")
            approval = Approval(args.approve, args.expected_generation, args.reason)
        calendar = Calendar(tuple(args.extra_day), tuple(args.cancel_day))
        report = synchronize(args.input, args.store, check=args.check, scheduled=args.scheduled,
                             calendar=calendar, approval=approval)
        warnings = {"invalid", "review", "awaiting_approval", "unknown_issue", "not_due", "stale"}
        exit_code = 2 if args.check and any(e["action"] in warnings for e in report.get("events", [])) else 0
    except BusyError:
        report, exit_code = {"status": "busy"}, 3
    except (ValueError, OSError) as exc:
        if isinstance(exc, ValidationError):
            message = exc.errors(include_input=False, include_url=False)[0]["msg"]
        elif isinstance(exc, OSError):
            message = f"文件读写失败 ({exc.errno})"
        else:
            message = str(exc)
        report, exit_code = {"status": "error", "message": message}, 1
    # One structured log per invocation for a terminal or systemd journal.
    report.setdefault("checked_at", datetime.now(BEIJING).isoformat())
    print(json.dumps(report, ensure_ascii=not sys.stdout.isatty()))
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
