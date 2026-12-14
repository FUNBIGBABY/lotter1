"""A08, A11 and A15 in real browsers on disposable loopback PostgreSQL."""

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

from app.assistant_pg import PostgresLedger, local_pool
from app.assistant_trial import options, trial_app
from app.source import Feed, sample_feed
from tests.native_postgres import API, temporary_postgres


def run(pg_bin: Path, browser: str, chat: bool = False):
    with temporary_postgres(pg_bin) as cluster, socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        origin = "http://127.0.0.1:" + str(sock.getsockname()[1])
        with patch.dict(os.environ, SHICAI_MIGRATION_DSN=cluster.dsn()):
            command.upgrade(Config(str(API / "alembic.ini")), "0006_quota")
        args = options(["--enable", "--web", "--postgres", "--guest-limit", "20" if chat else "1",
                        "--budget-units", "100" if chat else "3"])
        active = sample_feed("before")
        feed = Feed("sample", lambda: active.read(), lambda: active.now())
        with local_pool(cluster.dsn("shicai_app")) as pool:
            with patch("app.assistant_trial.sample_feed", return_value=feed):
                app = trial_app(args, PostgresLedger(pool), secrets.token_bytes(32))
            server = uvicorn.Server(uvicorn.Config(app, access_log=False, proxy_headers=False, log_level="warning"))
            worker = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
            worker.start()
            try:
                end = time.monotonic() + 10
                while not server.started:
                    if not worker.is_alive() or time.monotonic() > end:
                        raise RuntimeError("Preview did not start")
                    time.sleep(0.05)
                if chat:
                    # Only the test driver can move the fixture clock. No test
                    # route or fixture switch is exposed to the web page.
                    with subprocess.Popen(["node", "scripts/check-chat.mjs", browser, origin],
                                          cwd=API.parent / "web", text=True,
                                          stdout=subprocess.PIPE, stdin=subprocess.PIPE) as proc:
                        try:
                            for phase in ("waiting", "published"):
                                if proc.stdout.readline().strip() != phase:
                                    raise RuntimeError(f"Expected browser signal: {phase}")
                                active = sample_feed(phase)
                                print("ok", file=proc.stdin, flush=True)
                            if proc.wait(timeout=90):
                                raise RuntimeError("Chat checks failed")
                        finally:
                            if proc.poll() is None:
                                proc.terminate()
                else:
                    subprocess.run(["node", "scripts/check-assistant.mjs", browser, origin],
                                   cwd=API.parent / "web", check=True, timeout=120)
            finally:
                server.should_exit = True
                worker.join(timeout=10)

        with cluster.connect() as conn:
            totals = conn.execute("""
                SELECT count(*), count(DISTINCT subject_mac), count(*) FILTER (WHERE state='success'),
                       sum(reserved_units), sum(charged_units), (SELECT count(*) FROM shicai.message)
                FROM shicai.ai_request
            """).fetchone()
            if chat:
                n = totals[0]
                if n != 15 or totals != (n, 2, n, 2 * n, n, 0):
                    raise RuntimeError(f"Unexpected chat accounting totals: {totals}")
                print(f"{browser} OK: A08/A11/A17 guest, 2 guests, {n} simulated requests, 0 stored messages")
                return
            if totals != (2, 2, 2, 4, 2, 0):
                raise RuntimeError(f"Unexpected A15 accounting totals: {totals}")
        print(f"{browser} OK: A15, 2 guests, 2 completed, 2 units charged, 0 messages")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-bin", required=True, type=Path)
    parser.add_argument("--browser", required=True, choices=("chrome", "webkit"))
    parser.add_argument("--chat", action="store_true", help="Exercise placements and the delayed draw instead of A15")
    run(**vars(parser.parse_args()))
