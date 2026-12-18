"""Launch the persistent personal site on loopback. Browser checks use isolated storage."""

import argparse
import hmac
import os
import socket
import subprocess
import threading
import time
from contextlib import contextmanager, nullcontext
from pathlib import Path
from tempfile import TemporaryDirectory

import uvicorn

from app.assistant_trial import COMMANDS, operator_command, options, trial_runtime
from app.auth_store import AuthStore
from app.personal import personal_app
from app.sheet_store import SheetStore
from tests.native_postgres import API
from tests.personal_storage import StorageError, personal_storage
from tests.serve_account import WEB, trial_feed

PUBLIC = WEB / "dist-personal-db"


def settings(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--pg-bin", type=Path, required=True)
    parser.add_argument("--port", type=int, default=5198)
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


def make_site(storage, origin, assistant, *, updates=None, public=PUBLIC):
    if storage.live != (updates is not None):
        raise ValueError("开奖来源与个人库不匹配")
    cluster = storage.cluster
    # Separate the session and CSRF domains from the receipt MAC key. Keep
    # same-tab retry journals usable over an ordinary service restart.
    def key(scope):
        return hmac.digest(storage.sheet_secret, b"personal-v1/" + scope + b"/" + origin.encode(), "sha256")

    return personal_app(
        origin=origin, feed=updates.feed if updates else trial_feed(cluster), assistant=assistant,
        public=public, updates=updates,
        owner_id=storage.owner_id, csrf_secret=key(b"csrf"),
        auth_store=AuthStore(cluster.dsn("shicai_auth"), key(b"session")),
        sheets=SheetStore(cluster.dsn("shicai_app"), storage.sheet_secret),
    )


@contextmanager
def running_site(api, sock):
    server = uvicorn.Server(uvicorn.Config(api, access_log=False, proxy_headers=False, log_level="warning"))
    worker = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
    worker.start()
    try:
        deadline = time.monotonic() + 15
        while not server.started:
            if not worker.is_alive() or time.monotonic() > deadline:
                raise RuntimeError("个人版启动失败")
            time.sleep(.05)
        yield worker
    finally:
        server.should_exit = True
        worker.join(timeout=30)


def serve(api, sock, origin, args):
    with running_site(api, sock) as worker:
        if args.check:
            mode = "provider" if args.provider_fixture else "simulated"
            subprocess.run(["node", "scripts/check-personal.mjs", args.check, origin, mode],
                           cwd=WEB, check=True, timeout=180, env={**os.environ, "SHICAI_PERSONAL_CHECK": origin})
            return
        print(f"拾彩个人版 {origin}/ · 仅本机免登录 · 演示开奖 · 个人记录保存在本机数据库", flush=True)
        print(COMMANDS + " · exit 退出", flush=True)
        try:
            while worker.is_alive():
                line = input().strip()
                if line == "exit":
                    break
                if not operator_command(api, line):
                    print(COMMANDS, flush=True)
        except (KeyboardInterrupt, EOFError):
            pass


def personal_assistant(deepseek, provider_fixture=False, *, live=False):
    if deepseek:
        from app.deepseek_budget import DB_PATH
        if not DB_PATH.is_file() or not DB_PATH.with_suffix(DB_PATH.suffix + ".initialized").is_file():
            raise SystemExit("请先核实既有累计账本与初始化标记，个人版不会另建试用额度。")
    flags = options(["--enable", "--deepseek"] if deepseek or provider_fixture else ["--enable"])
    if not flags.deepseek:
        return trial_runtime(flags, enabled=True)
    from app.deepseek_trial import live_runtime
    if live:
        assistant = live_runtime(personal=True)
        if deepseek:
            print("DeepSeek · 北京时间每日预算 2 元，每月 30 元。默认逐次确认，已发送的请求可能计费。"
                  "开启同类直接发送后，后续同类请求也可能计费。", flush=True)
        return assistant
    assistant = live_runtime(max_input_bytes=flags.max_input_bytes, max_output_tokens=flags.max_output_tokens)
    if deepseek:
        print("DeepSeek · 工作区累计最多尝试 50 次，失败和超时也计入。默认逐次确认。"
              "勾选同类请求直接发送后，后续同类操作仍会外发并可能计费。", flush=True)
    return assistant


def main(argv=None):
    args = settings(argv)
    if PUBLIC.is_symlink() or not (PUBLIC / "index.html").is_file():
        raise SystemExit("请先执行 npm --prefix web run build:personal")
    fixture = nullcontext()
    if args.provider_fixture:
        from tests.check_deepseek import offline
        fixture = offline()
    work = API / "var"
    work.mkdir(exist_ok=True)
    workspace = TemporaryDirectory(dir=work, prefix="check-personal-") if args.check else nullcontext(work)
    with socket.socket() as sock, fixture, workspace as folder:
        sock.bind(("127.0.0.1", 0 if args.check else args.port))
        origin = "http://127.0.0.1:" + str(sock.getsockname()[1])
        with personal_storage(args.pg_bin.resolve(), Path(folder) / "personal") as storage:
            assistant = personal_assistant(args.deepseek, args.provider_fixture)
            serve(make_site(storage, origin, assistant), sock, origin, args)


if __name__ == "__main__":
    try:
        main()
    except StorageError as exc:
        raise SystemExit(str(exc)) from None
