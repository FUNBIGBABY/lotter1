"""Loopback-only personal site with a separate, dual-source draw history."""

import argparse
import os
import socket
import subprocess
from contextlib import nullcontext
from dataclasses import replace
from datetime import datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from app.assistant_trial import COMMANDS, operator_command
from app.draw_monitor import DrawMonitor
from app.ingest import Approval
from app.live_draws import DAYS, PUBLICATION_TIME
from app.models import BEIJING
from app.official_sources import Draw, GX_URLS, SH_URL
from tests.native_postgres import API
from tests.personal_storage import StorageError, personal_storage
from tests.serve_account import WEB
from tests.serve_personal import make_site, personal_assistant, running_site

PUBLIC = WEB / "dist-live"
HELP = COMMANDS + " · draw-status 查看开奖 · approve 期号 发布版本 复核依据 · exit 退出"


def settings(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--pg-bin", type=Path, required=True)
    parser.add_argument("--port", type=int, default=5199)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--deepseek", action="store_true", help="Use personal daily and monthly spending limits")
    mode.add_argument("--check", choices=("chrome", "webkit"), help="Use isolated offline fixtures")
    args = parser.parse_args(argv)
    if not 1 <= args.port <= 65535 or args.port == 80:
        parser.error("请指定有效的本机非默认端口")
    return args


def synthetic_pages():
    # Disposable browser check only. Use times relative to PostgreSQL's real write clock.
    now = datetime.now(BEIJING)
    codes = [c for c, day in DAYS.items() if datetime.combine(day, PUBLICATION_TIME, BEIJING) <= now][-100:]
    rows = [Draw(c, DAYS[c], (1, 4, 5, 10, 12, 33), 1 + n % 16, GX_URLS[n // 20], "a" * 64)
            for n, c in enumerate(codes)]
    return rows, [replace(row, source_ref=SH_URL, source_digest="b" * 64) for row in rows]


def check_browser(storage, origin, sock, engine):
    from app.db_draws import write_snapshot

    def unavailable():
        raise OSError("offline fixture")

    updates = DrawMonitor(storage.cluster, download=unavailable)
    assert not updates.check() and updates.status().generation == 0
    updates.download = synthetic_pages
    assert updates.check(), updates.status()
    assert updates.status().verified_count == 100
    initial = updates.snapshot()
    assert updates.check() and updates.snapshot() == initial

    # Make a single source disagree. Even a failure after SQL write/readback
    # must leave the cached version and the database in sync.
    pair = synthetic_pages()
    row = pair[0][0]
    pair[0][0] = replace(row, blue=16)
    updates.download = lambda: pair

    def fail_after_write(conn, snapshot):
        write_snapshot(conn, snapshot)
        raise RuntimeError("rollback fixture")

    with patch("app.draw_monitor.write_snapshot", fail_after_write):
        assert not updates.check() and updates.snapshot() == initial

    # Reopen from the database and simulate a network outage across that restart.
    updates = DrawMonitor(storage.cluster, download=unavailable)
    assert not updates.check() and updates.status().status == "offline"
    assert updates.snapshot() == initial
    updates.download = lambda: pair
    assert updates.check() and updates.status().verified_count == 99
    assert updates.status().status == "review"
    updates.download = synthetic_pages
    assert updates.check() and updates.status().verified_count == 99
    assert updates.check(Approval(row.code, updates.snapshot().generation, "fixture"))
    assert updates.status().verified_count == 100 and len(updates.snapshot().issues[0].revisions) == 1
    api = make_site(storage, origin, personal_assistant(False), updates=updates, public=PUBLIC)
    with running_site(api, sock):
        subprocess.run(["node", "scripts/check-live.mjs", engine, origin], cwd=WEB, check=True,
                       timeout=180, env={**os.environ, "SHICAI_LIVE_CHECK": origin})


def operate(api, updates, worker):
    print(HELP, flush=True)
    try:
        while worker.is_alive():
            line = input().strip()
            if line == "exit":
                break
            if line == "draw-status":
                print(updates.status().model_dump_json(), flush=True)
            elif line.startswith("approve "):
                parts = line.split(maxsplit=3)
                if len(parts) != 4 or not parts[2].isascii() or not parts[2].isdigit() or len(parts[2]) > 16:
                    print(HELP, flush=True)
                    continue
                approval = Approval(parts[1], int(parts[2]), parts[3])
                if not updates.check(approval):
                    print("未完成复核，请核对期号、版本、双源公告和更新状态。", flush=True)
                print(updates.status().model_dump_json(), flush=True)
            elif not operator_command(api, line):
                print(HELP, flush=True)
    except (KeyboardInterrupt, EOFError):
        pass


def main(argv=None):
    args = settings(argv)
    if PUBLIC.is_symlink() or not (PUBLIC / "index.html").is_file():
        raise SystemExit("请先执行 npm --prefix web run build:live")
    work = API / "var"
    work.mkdir(exist_ok=True)
    workspace = TemporaryDirectory(dir=work, prefix="check-live-") if args.check else nullcontext(work)
    with socket.socket() as sock, workspace as folder:
        sock.bind(("127.0.0.1", 0 if args.check else args.port))
        origin = "http://127.0.0.1:" + str(sock.getsockname()[1])
        with personal_storage(args.pg_bin.resolve(), Path(folder) / "live", live=True) as storage:
            if args.check:
                return check_browser(storage, origin, sock, args.check)
            updates = DrawMonitor(storage.cluster)
            api = make_site(storage, origin, personal_assistant(args.deepseek, live=True), updates=updates, public=PUBLIC)
            with running_site(api, sock) as worker, updates.scheduled():
                print(f"拾彩个人版 {origin}/ · 仅本机 · 真实开奖 · 自动核验广西福彩和上海福彩", flush=True)
                operate(api, updates, worker)


if __name__ == "__main__":
    try:
        main()
    except StorageError as exc:
        raise SystemExit(str(exc)) from None
