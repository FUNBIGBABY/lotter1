"""Loopback-only sample trial. Offline by default, paid requests require explicit opt-in."""

import argparse
import json
import logging
import os
import re
import threading
import time
from concurrent.futures import Future
from contextlib import ExitStack
from datetime import date
from pathlib import Path

import uvicorn
from starlette.staticfiles import StaticFiles

from .assistant_provider import DEFAULT_INPUT_BYTES, DEFAULT_OUTPUT_TOKENS, SCENARIOS, local_adapter, validate_limits
from .assistant_quota import Ledger, MemoryLedger, Policy, QuotaService
from .assistant_report import as_text, export_html
from .assistant_runtime import AssistantRuntime
from .main import create_app
from .service import ApiError
from .source import sample_feed


def add_trial_options(parser: argparse.ArgumentParser, *, account: bool = False):
    parser.add_argument("--deepseek", action="store_true", help="Opt into the 50-attempt paid local trial")
    parser.add_argument("--scenario", choices=SCENARIOS, default="ok")
    parser.add_argument("--max-concurrency", type=int, choices=range(1, 5), default=1)
    parser.add_argument("--timeout-seconds", type=float, default=3.0)
    parser.add_argument("--max-input-bytes", type=int, help="Override input limit for all actions")
    parser.add_argument("--max-output-tokens", type=int, default=DEFAULT_OUTPUT_TOKENS)
    defaults = Policy()
    if account:
        parser.add_argument("--account-limit", type=int, default=20, dest="daily_limit")
    else:
        parser.add_argument("--guest-limit", type=int, default=defaults.guest_limit, dest="daily_limit")
    parser.add_argument("--budget-units", type=int, default=defaults.budget_units)
    parser.add_argument("--reserve-units", type=int, default=defaults.reserve_units)
    parser.add_argument("--charge-units", type=int, default=defaults.charge_units)


def validate_trial(parser: argparse.ArgumentParser, args: argparse.Namespace):
    # Distinguish an explicit cap (also applies to free text) from per-action defaults.
    input_limit = DEFAULT_INPUT_BYTES if args.max_input_bytes is None else args.max_input_bytes
    if args.deepseek:
        if hasattr(args, "enable"):
            if not args.enable:
                parser.error("--deepseek requires --enable")
            args.console = True
        elif not getattr(args, "conversations", False) or getattr(args, "stage", None) != "write":
            parser.error("--deepseek requires --conversations --stage write, outside browser checks")
        if (args.scenario != "ok" or args.max_concurrency != 1 or args.timeout_seconds != 3.0
                or input_limit > DEFAULT_INPUT_BYTES or args.max_output_tokens > DEFAULT_OUTPUT_TOKENS
                or (args.budget_units, args.reserve_units, args.charge_units) != (100, 2, 1)):
            parser.error("DeepSeek 试用固定并发 1、超时 20 秒及独立预算，只允许调低输入和输出上限")
        args.timeout_seconds = 20
        # Daily admission uses integer slots. Monetary estimates live only in the lifetime ledger.
        args.budget_units, args.reserve_units, args.charge_units = 50, 1, 1
    else:
        args.max_input_bytes = input_limit
        if not 0.05 <= args.timeout_seconds <= 10:
            parser.error("timeout must be between 0.05 and 10 seconds")
    try:
        validate_limits(input_limit, args.max_output_tokens)
        args.policy = Policy(args.daily_limit, args.budget_units, args.reserve_units, args.charge_units)
    except ValueError as exc:
        parser.error(str(exc))


def trial_runtime(args: argparse.Namespace, *, enabled: bool) -> AssistantRuntime:
    if args.deepseek:
        from .deepseek_trial import NOTICE, live_runtime
        print(NOTICE, flush=True)
        return live_runtime(max_input_bytes=args.max_input_bytes, max_output_tokens=args.max_output_tokens)
    adapter = local_adapter(args.scenario, max_input_bytes=args.max_input_bytes,
                            max_output_tokens=args.max_output_tokens)
    return AssistantRuntime(adapter, enabled=enabled, max_concurrency=args.max_concurrency,
                            timeout_seconds=args.timeout_seconds)


def options(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--enable", action="store_true", help="Enable the assistant (off by default)")
    parser.add_argument("--console", action="store_true", help="Accept local operator commands on stdin")
    parser.add_argument("--port", type=int, default=8011)
    parser.add_argument("--phase", choices=("before", "waiting", "published", "corrected"), default="before")
    add_trial_options(parser)
    parser.add_argument("--postgres", action="store_true", help="Use an existing loopback trial database")
    parser.add_argument("--web", action="store_true", help="Also serve the dedicated local web build")
    args = parser.parse_args(argv)
    if not 1 <= args.port <= 65535:
        parser.error("port must be between 1 and 65535")
    validate_trial(parser, args)
    return args


def trial_app(args: argparse.Namespace, ledger: Ledger | None = None, guest_secret: bytes | None = None):
    if args.postgres and (ledger is None or guest_secret is None):
        raise ValueError("数据库模式须同时提供计次库和稳定密钥")
    runtime = trial_runtime(args, enabled=args.enable)
    meter = QuotaService(ledger if ledger is not None else MemoryLedger(), args.policy)
    api = create_app(sample_feed(args.phase), assistant=runtime, quota=meter, guest_secret=guest_secret)
    if args.web:
        public = Path(__file__).resolve().parents[2] / "web" / "dist-assistant"
        if public.is_symlink() or not (public / "index.html").is_file():
            raise SystemExit("请先执行 npm --prefix web run build:assistant")
        api.mount("/", StaticFiles(directory=public, html=True, follow_symlink=False))
    return api


COMMANDS = "助手控制台 · ai-off / ai-on / report / report-json / report-html（报告可加 YYYY-MM-DD）"


def switch_assistant(app, enabled: bool) -> None:
    # The runtime owns asyncio tasks. Never cancel them from the stdin thread.
    done = Future()

    def apply():
        if done.set_running_or_notify_cancel():
            try:
                app.state.assistant_runtime.set_enabled(enabled)
            except RuntimeError as exc:
                done.set_exception(exc)
            else:
                done.set_result(None)

    app.state.assistant_loop.call_soon_threadsafe(apply)
    try:
        done.result(timeout=5)
    except TimeoutError:
        done.cancel()
        raise


def operator_command(app, line: str) -> bool:
    if line in ("ai-off", "ai-on"):
        try:
            switch_assistant(app, line == "ai-on")
            print("助手已开启" if line == "ai-on" else "助手已停用", flush=True)
        except (RuntimeError, TimeoutError):
            print("未能确认助手状态，请检查本机服务", flush=True)
        return True
    parts = line.split()
    if not parts or parts[0] not in ("report", "report-json", "report-html"):
        return False
    if len(parts) > 2 or (len(parts) == 2 and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", parts[1])):
        print(COMMANDS, flush=True)
        return True
    try:
        data = app.state.assistant_report.snapshot(date.fromisoformat(parts[1]) if len(parts) == 2 else None)
        if parts[0] == "report-html":
            print(export_html(data), flush=True)
        elif parts[0] == "report-json":
            print(json.dumps(data, ensure_ascii=False, allow_nan=False), flush=True)
        else:
            print(as_text(data), flush=True)
    except ValueError:
        print("请使用最近 7 个北京时间自然日内的日期 YYYY-MM-DD", flush=True)
    except ApiError:
        print("暂时无法核实账本，请检查计次库及 0007_reports 迁移", flush=True)
    except OSError:
        print("报告写入失败，请检查本机报告目录", flush=True)
    return True


def serve_console(api, **settings):
    server = uvicorn.Server(uvicorn.Config(api, **settings))
    worker = threading.Thread(target=server.run, daemon=True)
    worker.start()
    try:
        end = time.monotonic() + 10
        while not server.started:
            if not worker.is_alive() or time.monotonic() >= end:
                raise SystemExit("本机试用服务未启动")
            time.sleep(0.05)
        print(COMMANDS + " · exit 退出", flush=True)
        while worker.is_alive():
            line = input().strip()
            if line == "exit":
                break
            if not operator_command(api, line):
                print(COMMANDS, flush=True)
    except (EOFError, KeyboardInterrupt):
        pass
    finally:
        server.should_exit = True
        worker.join(timeout=15)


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
        mode = "DeepSeek" if args.deepseek else args.scenario if args.enable else "off"
        print(f"Local trial: http://127.0.0.1:{args.port} ({mode})", flush=True)
        # No request URLs in access logs. Never accept an external bind address.
        serve = serve_console if args.console else uvicorn.run
        serve(api, host="127.0.0.1", port=args.port, access_log=False, proxy_headers=False, log_level="warning")


if __name__ == "__main__":
    main()
