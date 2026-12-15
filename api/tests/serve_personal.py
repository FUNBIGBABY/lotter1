"""Launch the personal site on loopback with an isolated, temporary PostgreSQL database."""

import argparse
import os
import secrets
import socket
import subprocess
import threading
import time
from contextlib import nullcontext
from pathlib import Path
from unittest.mock import patch

import uvicorn
from alembic import command
from alembic.config import Config

from app.assistant_trial import COMMANDS, operator_command, options, trial_runtime
from app.auth_store import AuthStore
from app.personal import personal_app
from app.sheet_store import SheetStore
from tests.native_postgres import API, temporary_postgres
from tests.serve_account import WEB, publish_trial, trial_feed


def settings(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--pg-bin", type=Path, required=True)
    parser.add_argument("--port", type=int, default=5197)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--deepseek", action="store_true", help="Use the existing shared 50-attempt budget")
    mode.add_argument("--check", choices=("chrome", "webkit"), help="Run an isolated offline browser check")
    parser.add_argument("--provider-fixture", action="store_true", help="Intercept outbound traffic during --check")
    args = parser.parse_args(argv)
    if not 1 <= args.port <= 65535 or args.port == 80:
        parser.error("请指定有效的本机非默认端口")
    if args.provider_fixture and not args.check:
        parser.error("--provider-fixture 仅供离线联调使用")
    return args


def serve(api, sock, origin, args):
    server = uvicorn.Server(uvicorn.Config(api, access_log=False, proxy_headers=False, log_level="warning"))
    worker = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
    worker.start()
    try:
        deadline = time.monotonic() + 15
        while not server.started:
            if not worker.is_alive() or time.monotonic() > deadline:
                raise RuntimeError("个人版启动失败")
            time.sleep(.05)
        if args.check:
            mode = "provider" if args.provider_fixture else "simulated"
            subprocess.run(["node", "scripts/check-personal.mjs", args.check, origin, mode],
                           cwd=WEB, check=True, timeout=180, env={**os.environ, "SHICAI_PERSONAL_CHECK": origin})
            return
        print(f"拾彩个人版 {origin}/ · 仅本机免登录 · 演示数据 · 服务关闭后清空个人临时库", flush=True)
        print(COMMANDS + " · exit 退出", flush=True)
        while worker.is_alive():
            line = input().strip()
            if line == "exit":
                break
            if not operator_command(api, line):
                print(COMMANDS, flush=True)
    except (KeyboardInterrupt, EOFError):
        pass
    finally:
        server.should_exit = True
        worker.join(timeout=30)


def main(argv=None):
    args = settings(argv)
    public = WEB / "dist-personal"
    if public.is_symlink() or not (public / "index.html").is_file():
        raise SystemExit("请先执行 npm --prefix web run build:personal")
    fixture = nullcontext()
    if args.provider_fixture:
        from tests.check_deepseek import offline
        fixture = offline()
    if args.deepseek:
        from app.deepseek_budget import DB_PATH
        if not DB_PATH.is_file() or not DB_PATH.with_suffix(DB_PATH.suffix + ".initialized").is_file():
            raise SystemExit("请先核实既有累计账本与初始化标记，个人版不会另建试用额度。")
    flags = options(["--enable", "--deepseek"] if args.deepseek or args.provider_fixture else ["--enable"])
    with socket.socket() as sock, fixture:
        sock.bind(("127.0.0.1", 0 if args.check else args.port))
        origin = "http://127.0.0.1:" + str(sock.getsockname()[1])
        with temporary_postgres(args.pg_bin.resolve()) as cluster:
            with patch.dict(os.environ, SHICAI_MIGRATION_DSN=cluster.dsn()):
                command.upgrade(Config(str(API / "alembic.ini")), "0007_reports")
            publish_trial(cluster)
            if flags.deepseek:
                from app.deepseek_trial import live_runtime
                assistant = live_runtime(max_input_bytes=flags.max_input_bytes, max_output_tokens=flags.max_output_tokens)
                if args.deepseek:
                    print("DeepSeek · 工作区累计最多尝试 50 次，失败和超时也计入。默认逐次确认。"
                          "勾选同类请求直接发送后，后续同类操作仍会外发并可能计费。", flush=True)
            else:
                assistant = trial_runtime(flags, enabled=True)
            api = personal_app(
                origin=origin, feed=trial_feed(cluster), assistant=assistant, public=public,
                auth_store=AuthStore(cluster.dsn("shicai_auth"), secrets.token_bytes(32)),
                sheets=SheetStore(cluster.dsn("shicai_app"), secrets.token_bytes(32)),
            )
            serve(api, sock, origin, args)


if __name__ == "__main__":
    main()
