"""Disposable account preview, bound to IPv4 loopback. No external mail or database."""

import argparse
import os
import secrets
import socket
import subprocess
import threading
import time
from pathlib import Path
from unittest.mock import patch

import uvicorn
from alembic import command
from alembic.config import Config
from starlette.staticfiles import StaticFiles

from app.auth import AuthService, masked
from app.auth_store import AuthStore
from app.guest import follow_release
from app.main import create_app
from app.source import Feed, sample_feed
from tests.native_postgres import API, Cluster, temporary_postgres

WEB = API.parent / "web"


def browser_check(browser: str, cluster: Cluster, origin: str, inbox: Path, cutoff: threading.Event):
    """Browser controls the fixture via private pipes. The site has no test or inbox endpoints."""
    args = ["node", "scripts/check-account.mjs", browser, origin, str(inbox)]
    with subprocess.Popen(args, cwd=WEB, text=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
        try:
            for line in proc.stdout:
                action = line.strip()
                if action == "expire":
                    with cluster.connect() as conn:
                        conn.execute("""
                            UPDATE shicai.auth_challenge
                            SET issued_at = issued_at - interval '6 minutes',
                                expires_at = expires_at - interval '6 minutes'
                            WHERE consumed_at IS NULL
                        """)
                elif action == "cutoff":
                    cutoff.set()
                elif action == "resend":
                    with cluster.connect() as conn:
                        conn.execute("UPDATE shicai.auth_challenge SET issued_at = issued_at - interval '61 seconds'")
                elif action == "done":
                    break
                else:
                    raise RuntimeError("Unexpected browser trial command")
                proc.stdin.write("ok\n")
                proc.stdin.flush()
            if proc.wait(timeout=15):
                raise RuntimeError("Account browser checks failed")
        finally:
            if proc.poll() is None:
                proc.kill()
    with cluster.connect() as conn:
        counts = conn.execute("""
            SELECT (SELECT count(*) FROM shicai.app_user),
                   (SELECT count(*) FROM shicai.auth_session WHERE revoked_at IS NULL),
                   (SELECT count(*) FROM shicai.sheet), (SELECT count(*) FROM shicai.draft),
                   (SELECT count(*) FROM shicai.favorite), (SELECT count(*) FROM shicai.analysis)
        """).fetchone()
        if counts != (2, 0, 0, 0, 0, 0):
            raise RuntimeError("Unexpected session or private data remaining after the trial")
    print(f"{browser} OK: A16, 2 accounts, 0 active sessions, 0 uploads")


def run(pg_bin: Path, port: int, check: str | None):
    public = WEB / "dist-account"
    if not (public / "index.html").is_file() or public.is_symlink():
        raise RuntimeError("Build the trial first with npm --prefix web run build:account")
    with socket.socket() as sock, temporary_postgres(pg_bin) as cluster:
        sock.bind(("127.0.0.1", 0 if check else port))
        origin = "http://127.0.0.1:" + str(sock.getsockname()[1])
        with patch.dict(os.environ, SHICAI_MIGRATION_DSN=cluster.dsn()):
            command.upgrade(Config(str(API / "alembic.ini")), "0003_auth")
        inbox = cluster.root / "inbox.txt"
        inbox.write_text("模拟收件箱为空。请在拾彩试用页获取验证码。\n", encoding="utf8")

        def deliver(email, code):
            # A single message, outside the public tree. Never log the address or code.
            temp = cluster.root / (secrets.token_hex(12) + ".tmp")
            with temp.open("x", encoding="utf8") as mail:
                mail.write(f"{masked(email)}\n{code}\n")
            temp.replace(inbox)

        cutoff = threading.Event()
        before, after = sample_feed("before"), sample_feed("waiting")
        feed = Feed("sample", before.read, lambda: after.now() if cutoff.is_set() else before.now())
        secret = secrets.token_bytes(32)
        auth = AuthService(store=AuthStore(cluster.dsn("shicai_auth"), secret),
                           deliver=deliver, secret=secret, origin=origin)
        app = create_app(feed, auth=auth, check_entry=follow_release(None))
        app.mount("/", StaticFiles(directory=public, html=True, follow_symlink=False))
        server = uvicorn.Server(uvicorn.Config(app, access_log=False, proxy_headers=False, log_level="warning"))
        if not check:
            print(f"Local preview: {origin}/\nSimulated inbox: {inbox}\nCtrl+C to stop and discard.", flush=True)
            server.run(sockets=[sock])
            return
        worker = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        worker.start()
        try:
            end = time.monotonic() + 10
            while not server.started:
                if not worker.is_alive() or time.monotonic() > end:
                    raise RuntimeError("Preview did not start")
                time.sleep(0.05)
            browser_check(check, cluster, origin, inbox, cutoff)
        finally:
            server.should_exit = True
            worker.join(timeout=10)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-bin", required=True, type=Path)
    parser.add_argument("--port", type=int, default=5186)
    parser.add_argument("--check", choices=("chrome", "webkit"), help="Run the browser checks and exit")
    run(**vars(parser.parse_args()))
