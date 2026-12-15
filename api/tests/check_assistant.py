"""A07, A08, A11 and A15 in real browsers on disposable loopback PostgreSQL."""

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
from app.assistant_trial import options, switch_assistant, trial_app
from app.source import Feed, sample_feed
from tests.native_postgres import API, temporary_postgres


def run(pg_bin: Path, browser: str, chat: bool = False, operations: bool = False, *,
        provider: bool = False, follow_ups: bool = False):
    with temporary_postgres(pg_bin) as cluster, socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        origin = "http://127.0.0.1:" + str(sock.getsockname()[1])
        with patch.dict(os.environ, SHICAI_MIGRATION_DSN=cluster.dsn()):
            command.upgrade(Config(str(API / "alembic.ini")), "0007_reports")
        args = options(["--enable", "--web", "--postgres", "--guest-limit", "20" if chat or operations else "1",
                        "--budget-units", "100" if chat or operations else "3"] + (["--deepseek"] if provider else []))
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
                if chat or operations:
                    # Only the test driver can move the fixture clock or switch
                    # the assistant. No control route is exposed to the page.
                    script = "check-chat.mjs" if chat else "check-assistant-operations.mjs"
                    phases = ("waiting", "published") if chat else ("pause", "resume") * 2
                    flags = []
                    if provider:
                        flags.append("--follow-ups" if follow_ups else "--provider")
                        if chat:
                            phases = ()  # I08 and I09 use a fixed sample throughout.
                    with subprocess.Popen(["node", "scripts/" + script, browser, origin, *flags],
                                          cwd=API.parent / "web", text=True,
                                          stdout=subprocess.PIPE, stdin=subprocess.PIPE) as proc:
                        try:
                            for phase in phases:
                                if proc.stdout.readline().strip() != phase:
                                    raise RuntimeError(f"Expected browser signal: {phase}")
                                if chat:
                                    active = sample_feed(phase)
                                else:
                                    switch_assistant(app, phase == "resume")
                                print("ok", file=proc.stdin, flush=True)
                            if proc.wait(timeout=90):
                                raise RuntimeError(f"{script} failed")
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
            if operations:
                if totals != ((2, 2, 2, 2, 2, 0) if provider else (4, 2, 4, 8, 4, 0)):
                    raise RuntimeError(f"Unexpected pause/resume accounting totals: {totals}")
                print(f"{browser} OK: A07, 2 guests, 2 five-ticket PNGs, {totals[0]} completed, 2 disabled, 0 messages")
                return
            if chat and provider:
                count, label = (8, "I09") if follow_ups else (4, "I08")
                if totals != (count, 2, count, count, count, 0):
                    raise RuntimeError(f"Unexpected question accounting totals: {totals}")
                print(f"{browser} OK: {label}, 2 guests, {count} offline questions, 0 stored messages")
                return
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
    checks = parser.add_mutually_exclusive_group()
    checks.add_argument("--chat", action="store_true", help="Exercise placements and the delayed draw instead of A15")
    checks.add_argument("--operations", action="store_true", help="Exercise A07 and assistant pause/resume")
    run(**vars(parser.parse_args()))
