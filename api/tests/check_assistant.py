"""A15 in a real browser using a disposable loopback PostgreSQL database."""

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
from tests.native_postgres import API, temporary_postgres


def run(pg_bin: Path, browser: str):
    with temporary_postgres(pg_bin) as cluster, socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        origin = "http://127.0.0.1:" + str(sock.getsockname()[1])
        with patch.dict(os.environ, SHICAI_MIGRATION_DSN=cluster.dsn()):
            command.upgrade(Config(str(API / "alembic.ini")), "0006_quota")
        args = options(["--enable", "--web", "--postgres", "--guest-limit", "1", "--budget-units", "3"])
        with local_pool(cluster.dsn("shicai_app")) as pool:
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
            if totals != (2, 2, 2, 4, 2, 0):
                raise RuntimeError(f"Unexpected A15 accounting totals: {totals}")
        print(f"{browser} OK: A15, 2 guests, 2 completed, 2 units charged, 0 messages")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-bin", required=True, type=Path)
    parser.add_argument("--browser", required=True, choices=("chrome", "webkit"))
    run(**vars(parser.parse_args()))
