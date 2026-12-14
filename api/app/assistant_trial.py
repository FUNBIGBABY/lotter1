"""Loopback-only simulator. No provider keys, real data feeds or account store."""

import argparse
import logging
import os
import re
from contextlib import ExitStack
from pathlib import Path

import uvicorn
from starlette.staticfiles import StaticFiles

from .assistant_models import MockAdapter
from .assistant_quota import Ledger, MemoryLedger, Policy, QuotaService
from .assistant_runtime import AssistantRuntime
from .main import create_app
from .source import sample_feed


def options(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--enable", action="store_true", help="Enable the local mock (off by default)")
    parser.add_argument("--port", type=int, default=8011)
    parser.add_argument("--phase", choices=("before", "waiting", "published", "corrected"), default="before")
    parser.add_argument("--scenario", choices=MockAdapter.scenarios, default="ok")
    parser.add_argument("--max-concurrency", type=int, choices=range(1, 5), default=1)
    parser.add_argument("--timeout-seconds", type=float, default=3.0)
    defaults = Policy()
    parser.add_argument("--guest-limit", type=int, default=defaults.guest_limit)
    parser.add_argument("--budget-units", type=int, default=defaults.budget_units)
    parser.add_argument("--reserve-units", type=int, default=defaults.reserve_units)
    parser.add_argument("--charge-units", type=int, default=defaults.charge_units)
    parser.add_argument("--postgres", action="store_true", help="Use an existing loopback trial database")
    parser.add_argument("--web", action="store_true", help="Also serve the dedicated local web build")
    args = parser.parse_args(argv)
    if not 1 <= args.port <= 65535:
        parser.error("port must be between 1 and 65535")
    if not 0.05 <= args.timeout_seconds <= 10:
        parser.error("timeout must be between 0.05 and 10 seconds")
    try:
        args.policy = Policy(args.guest_limit, args.budget_units, args.reserve_units, args.charge_units)
    except ValueError as exc:
        parser.error(str(exc))
    return args


def trial_app(args: argparse.Namespace, ledger: Ledger | None = None, guest_secret: bytes | None = None):
    if args.postgres and (ledger is None or guest_secret is None):
        raise ValueError("数据库模式须同时提供计次库和稳定密钥")
    runtime = AssistantRuntime(MockAdapter(args.scenario), enabled=args.enable,
                               max_concurrency=args.max_concurrency, timeout_seconds=args.timeout_seconds)
    meter = QuotaService(ledger if ledger is not None else MemoryLedger(), args.policy)
    api = create_app(sample_feed(args.phase), assistant=runtime, quota=meter, guest_secret=guest_secret)
    if args.web:
        public = Path(__file__).resolve().parents[2] / "web" / "dist-assistant"
        if public.is_symlink() or not (public / "index.html").is_file():
            raise SystemExit("请先执行 npm --prefix web run build:assistant")
        api.mount("/", StaticFiles(directory=public, html=True, follow_symlink=False))
    return api


def main() -> None:
    args = options()
    logging.basicConfig(level=logging.WARNING, format="%(levelname)s %(name)s %(message)s")
    logging.getLogger("app.assistant_http").setLevel(logging.INFO)
    with ExitStack() as stack:
        if args.postgres:
            from .assistant_pg import PostgresLedger, local_pool
            secret = os.getenv("SHICAI_ASSISTANT_SECRET", "")
            if not re.fullmatch("[a-fA-F0-9]{64}", secret):
                raise SystemExit("请提供独立的 64 位十六进制 SHICAI_ASSISTANT_SECRET")
            pool = stack.enter_context(local_pool(os.getenv("SHICAI_ASSISTANT_DSN", "")))
            api = trial_app(args, PostgresLedger(pool), bytes.fromhex(secret))
        else:
            api = trial_app(args)
        print(f"Local simulator: http://127.0.0.1:{args.port} ({args.scenario if args.enable else 'off'})", flush=True)
        # No request URLs in access logs. Never accept an external bind address.
        uvicorn.run(api, host="127.0.0.1", port=args.port,
                    access_log=False, proxy_headers=False, log_level="warning")


if __name__ == "__main__":
    main()
