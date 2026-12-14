"""Disposable account preview, bound to IPv4 loopback. No external mail or database."""

import argparse
import os
import secrets
import socket
import subprocess
import threading
import time
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

import uvicorn
from alembic import command
from alembic.config import Config
from starlette.staticfiles import StaticFiles

from app.auth import AuthService, masked
from app.auth_store import AuthStore
from app.db_draws import read_snapshot, write_snapshot
from app.guest import follow_release
from app.main import create_app
from app.models import BEIJING, Snapshot
from app.sheet_store import SheetStore
from app.source import Feed, sample_feed
from tests.native_postgres import API, Cluster, temporary_postgres

WEB = API.parent / "web"


def publish_trial(cluster: Cluster, *, cutoff: bool = False):
    """Install the sample or move its adjacent windows together in the real trial database."""
    with cluster.connect("shicai_sync") as conn, conn.transaction():
        conn.execute("SELECT pg_advisory_xact_lock(1936222563, 2)")
        if cutoff:
            # Finish in-flight confirmations before choosing the new boundary.
            conn.execute("SELECT code FROM shicai.issue WHERE schedule_state='verified' ORDER BY sort_key FOR UPDATE")
        now = conn.execute("SELECT clock_timestamp()").fetchone()[0].astimezone(BEIJING)
        if cutoff:
            sample = read_snapshot(conn)
            if sample is None:
                raise RuntimeError("Trial schedule has not been initialized")
            current, upcoming = sample.issues[-2:]
            if current.cutoff_at <= now:
                return
            current.cutoff_at = current.sealed_at = upcoming.selection_from = now
            current.schedule_checked_at = upcoming.schedule_checked_at = now
            sample.generation += 1
        else:
            sample = sample_feed("before").read()
            # Move every date by whole days. The original 48-hour selection
            # window will have between 1 and 25 hours left when the trial starts.
            shift = timedelta(days=(now + timedelta(hours=1) - sample.issues[-2].cutoff_at).days + 1)
            for issue in sample.issues:
                issue.draw_date += shift
                for field in ("selection_from", "cutoff_at", "schedule_checked_at",
                              "sealed_at", "result_observed_at"):
                    if (stamp := getattr(issue, field)) is not None:
                        setattr(issue, field, stamp + shift)
                for revision in issue.revisions:
                    revision.checked_at += shift
        sample.published_at = now
        write_snapshot(conn, sample)


def trial_feed(cluster: Cluster) -> Feed:
    def read() -> Snapshot:
        with cluster.connect("shicai_reader") as conn, conn.transaction():
            conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            snapshot = read_snapshot(conn)
            if snapshot is None:
                raise ValueError("Missing trial schedule")
            return snapshot

    return Feed("sample", read, lambda: datetime.now(BEIJING))


def browser_check(browser: str, cluster: Cluster, origin: str, inbox: Path, *, suite: str):
    """Browser controls the fixture via private pipes. The site has no test or inbox endpoints."""
    script = "scripts/check-account.mjs" if suite == "account" else "scripts/check-sheets.mjs"
    args = ["node", script, browser, origin, str(inbox)]
    if suite in ("imports", "retry", "deletion"):
        args.append("--" + suite)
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
                    publish_trial(cluster, cutoff=True)
                elif action == "queue-cutoff" and suite == "sheets":
                    # Hold the account lock before the browser starts its final
                    # edit. Publish the cutoff only when the edit is queued.
                    with cluster.connect() as conn, conn.transaction():
                        conn.execute("SELECT id FROM shicai.app_user FOR UPDATE")
                        proc.stdin.write("ok\n")
                        proc.stdin.flush()
                        deadline = time.monotonic() + 8
                        while not conn.execute("""
                            SELECT EXISTS (SELECT FROM pg_locks WHERE NOT granted
                                AND pg_backend_pid() = ANY(pg_blocking_pids(pid)))
                        """).fetchone()[0]:
                            if time.monotonic() > deadline:
                                raise TimeoutError("Browser write did not reach the account lock")
                            time.sleep(0.01)
                        publish_trial(cluster, cutoff=True)
                    continue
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
                   (SELECT count(*) FROM shicai.favorite), (SELECT count(*) FROM shicai.analysis),
                   (SELECT count(*) FROM shicai.pick)
        """).fetchone()
        expected = {
            "account": (2, 0, 0, 0, 0, 0, 0),
            "sheets": (2, 0, 1, 2, 1, 2, 5),
            "imports": (2, 0, 1, 2, 1, 1, 1),
            "retry": (2, 0, 1, 1, 2, 2, 1),
            "deletion": (2, 0, 2, 2, 2, 3, 0),
        }[suite]
        if counts != expected:
            raise RuntimeError("Unexpected session or private data remaining after the trial")
        if suite == "retry":
            receipts = conn.execute("""
                SELECT (SELECT count(*) FROM shicai.mark),
                       (SELECT count(*) FROM shicai.import_receipt),
                       (SELECT count(*) FROM shicai.write_receipt WHERE import_statuses IS NOT NULL),
                       (SELECT count(*) FROM shicai.app_user WHERE sync_version=1)
            """).fetchone()
            if receipts != (4, 8, 2, 2):
                raise RuntimeError("Expected four marks, eight imported items and one batch per account")
        if suite == "deletion":
            deleted = conn.execute("""
                SELECT (SELECT count(*) FROM shicai.sheet WHERE history_deleted_at IS NOT NULL),
                       (SELECT count(*) FROM shicai.change_log WHERE entity='sheet' AND removed),
                       (SELECT count(*) FROM shicai.change_log WHERE entity='analysis' AND removed),
                       (SELECT count(*) FROM shicai.mark),
                       (SELECT count(*) FROM shicai.mark WHERE kind='circle'
                        AND a_issue='2026139' AND a_color='red' AND a_num=8),
                       (SELECT count(*) FROM shicai.import_receipt)
            """).fetchone()
            if deleted != (2, 2, 1, 4, 3, 10):
                raise RuntimeError("Unexpected deletion events, remaining marks or retained import keys")
    if suite == "deletion":
        print(f"{browser} OK: A22/A28/A29, 2 deleted sheets, 0 picks, 2 drafts, 2 favorites, 3 analyses, 4 marks")
    elif suite == "retry":
        print(f"{browser} OK: A27, 2 accounts, 0 sessions, 1 pick, 1 draft, 2 favorites, 2 analyses, 4 marks")
    elif suite == "imports":
        print(f"{browser} OK: A10/A26, 2 accounts, 0 sessions, 1 pick, 2 drafts, 1 favorite, 1 analysis")
    elif suite == "sheets":
        print(f"{browser} OK: A14/A21/A23, 2 accounts, 0 sessions, 1 sheet, 5 picks, 2 drafts, 1 favorite, 2 analyses")
    else:
        print(f"{browser} OK: A16, 2 accounts, 0 active sessions, 0 uploads")


def run(pg_bin: Path, port: int, check: str | None, check_sheets: str | None = None,
        check_imports: str | None = None, check_retry: str | None = None, check_deletion: str | None = None):
    suites = {"account": check, "sheets": check_sheets, "imports": check_imports,
              "retry": check_retry, "deletion": check_deletion}
    suite, browser = next(((name, engine) for name, engine in suites.items() if engine), (None, None))
    public = WEB / "dist-sync"
    if not (public / "index.html").is_file() or public.is_symlink():
        raise RuntimeError("Build the trial first with npm --prefix web run build:account")
    with socket.socket() as sock, temporary_postgres(pg_bin) as cluster:
        sock.bind(("127.0.0.1", 0 if browser else port))
        origin = "http://127.0.0.1:" + str(sock.getsockname()[1])
        with patch.dict(os.environ, SHICAI_MIGRATION_DSN=cluster.dsn()):
            command.upgrade(Config(str(API / "alembic.ini")), "0004_imports")
        inbox = cluster.root / "inbox.txt"
        inbox.write_text("模拟收件箱为空。请在拾彩试用页获取验证码。\n", encoding="utf8")

        def deliver(email, code):
            # A single message, outside the public tree. Never log the address or code.
            temp = cluster.root / (secrets.token_hex(12) + ".tmp")
            with temp.open("x", encoding="utf8") as mail:
                mail.write(f"{masked(email)}\n{code}\n")
            temp.replace(inbox)

        publish_trial(cluster)
        secret = secrets.token_bytes(32)
        auth = AuthService(store=AuthStore(cluster.dsn("shicai_auth"), secret),
                           deliver=deliver, secret=secret, origin=origin)
        sheets = SheetStore(cluster.dsn("shicai_app"), secrets.token_bytes(32))
        app = create_app(trial_feed(cluster), auth=auth, sheets=sheets, check_entry=follow_release(None))
        app.mount("/", StaticFiles(directory=public, html=True, follow_symlink=False))
        server = uvicorn.Server(uvicorn.Config(app, access_log=False, proxy_headers=False, log_level="warning"))
        worker = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        worker.start()
        try:
            end = time.monotonic() + 10
            while not server.started:
                if not worker.is_alive() or time.monotonic() > end:
                    raise RuntimeError("Preview did not start")
                time.sleep(0.05)
            if browser and suite:
                browser_check(browser, cluster, origin, inbox, suite=suite)
            else:
                print(f"Local preview: {origin}/\nSimulated inbox: {inbox}\n"
                      "Type cutoff and press Enter to close 2026142. Ctrl+C to stop and discard.", flush=True)
                while worker.is_alive():
                    try:
                        if input().strip() == "cutoff":
                            publish_trial(cluster, cutoff=True)
                            print("2026142 closed. Refresh the page to select 2026143.", flush=True)
                    except EOFError:
                        while worker.is_alive():
                            worker.join(timeout=1)
        except KeyboardInterrupt:
            if browser:
                raise
        finally:
            server.should_exit = True
            worker.join(timeout=10)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-bin", required=True, type=Path)
    parser.add_argument("--port", type=int, default=5188)
    checks = parser.add_mutually_exclusive_group()
    checks.add_argument("--check", choices=("chrome", "webkit"), help="Run the A16 browser checks and exit")
    checks.add_argument("--check-sheets", choices=("chrome", "webkit"), help="Check account sheets and sync")
    checks.add_argument("--check-imports", choices=("chrome", "webkit"), help="Check guest preview and draft conflicts")
    checks.add_argument("--check-retry", choices=("chrome", "webkit"), help="Check per-item receipts and interrupted imports")
    checks.add_argument("--check-deletion", choices=("chrome", "webkit"), help="Check history deletion across devices")
    run(**vars(parser.parse_args()))
