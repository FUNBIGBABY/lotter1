"""Disposable account preview on loopback. No external mail or database. Model use requires --deepseek."""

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
from starlette.responses import Response
from starlette.staticfiles import StaticFiles

from app.account_rollout import AccountRollout, OPERATIONS, Stage
from app.assistant_trial import COMMANDS, add_trial_options, operator_command, trial_runtime, validate_trial
from app.auth import AuthService, masked
from app.auth_store import AuthStore
from app.db_draws import read_snapshot, write_snapshot
from app.main import create_app
from app.models import BEIJING, Snapshot
from app.sheet_store import SheetStore
from app.source import Feed, sample_feed
from tests.native_postgres import API, Cluster, temporary_postgres

WEB = API.parent / "web"


def publish_trial(cluster: Cluster, *, cutoff: bool = False, reveal: bool = False, persistent: bool = False):
    """Install the sample or move its adjacent windows together in the real trial database."""
    with cluster.connect("shicai_sync") as conn, conn.transaction():
        conn.execute("SELECT pg_advisory_xact_lock(1936222563, 2)")
        if cutoff or reveal:
            # Finish in-flight confirmations before choosing the new boundary.
            conn.execute("SELECT code FROM shicai.issue WHERE schedule_state='verified' ORDER BY sort_key FOR UPDATE")
        now = conn.execute("SELECT clock_timestamp()").fetchone()[0].astimezone(BEIJING)
        if cutoff or reveal:
            sample = read_snapshot(conn)
            if sample is None:
                raise RuntimeError("Trial schedule has not been initialized")
            current, upcoming = sample.issues[-2:]
            if reveal:
                if current.cutoff_at > now:
                    raise ValueError("Close the trial issue before publishing its result")
                if current.result_state == "verified":
                    return
                # The natural cutoff can also elapse without a console command.
                current.sealed_at = current.sealed_at or current.cutoff_at
                result = sample_feed("published").read().issues[-2]
                current.revisions = result.revisions
                current.revisions[0].checked_at = now
                current.result_state = result.result_state
                current.active_version = result.active_version
            elif current.cutoff_at <= now:
                return
            else:
                current.cutoff_at = current.sealed_at = upcoming.selection_from = now
                current.schedule_checked_at = upcoming.schedule_checked_at = now
            sample.generation += 1
        else:
            sample = sample_feed("before").read()
            # Keep the target on today's Beijing date so even a late-evening
            # rehearsal can publish it immediately after a manual cutoff.
            current, upcoming = sample.issues[-2:]
            shift = now.date() - current.draw_date
            for issue in sample.issues:
                issue.draw_date += shift
                for field in ("selection_from", "cutoff_at", "schedule_checked_at",
                              "sealed_at", "result_observed_at"):
                    if (stamp := getattr(issue, field)) is not None:
                        setattr(issue, field, stamp + shift)
                for revision in issue.revisions:
                    revision.checked_at += shift
            current.cutoff_at = upcoming.selection_from = now + timedelta(hours=2)
            if persistent:
                # A one-time, fixed demo calendar. Reopening the personal store
                # must never reopen a closed issue or move a saved ticket.
                current.cutoff_at = upcoming.selection_from = now + timedelta(days=7)
                upcoming.cutoff_at = current.cutoff_at + timedelta(days=7)
                current.draw_date = current.cutoff_at.date()
                upcoming.draw_date = upcoming.cutoff_at.date()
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


def browser_check(browser: str, cluster: Cluster, origin: str, inbox: Path, *, suite: str, rollout: AccountRollout):
    """Browser controls the fixture via private pipes. The site has no test or inbox endpoints."""
    script = "scripts/check-account.mjs" if suite == "account" else "scripts/check-sheets.mjs"
    args = ["node", script, browser, origin, str(inbox)]
    if suite not in ("account", "sheets"):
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
                elif action == "reveal" and suite in ("boundaries", "conversations", "provider"):
                    publish_trial(cluster, reveal=True)
                elif action in OPERATIONS and suite == "rollout":
                    rollout.set_stage(action)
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
            "rollout": (2, 0, 1, 1, 2, 1, 2),
            "boundaries": (1, 0, 2, 1, 0, 2, 6),
            "conversations": (1, 0, 1, 0, 0, 0, 1),
            "provider": (1, 0, 0, 0, 0, 0, 0),
            "questions": (1, 0, 0, 0, 0, 0, 0),
            "follow-ups": (1, 0, 0, 0, 0, 0, 0),
            "preferences": (1, 0, 0, 0, 0, 0, 0),
            "temporary-memory": (2, 0, 0, 0, 0, 0, 0),
        }[suite]
        if counts != expected:
            raise RuntimeError(f"Unexpected trial counts: {counts} (expected {expected})")
        if suite == "temporary-memory":
            accounts = conn.execute("""
                SELECT u.memory_enabled, u.memory_version, p.color, p.num, p.choice
                  FROM shicai.app_user u LEFT JOIN shicai.preference p ON u.id=p.user_id
                 ORDER BY u.email_key
            """).fetchall()
            if accounts != [(True, 4, "red", 16, "keep"), (False, 0, None, None, None)]:
                raise RuntimeError("Temporary requests must never change the saved rules or switch")
            # One completed request was held at HTTP delivery while the user withdrew consent.
            totals = conn.execute("""
                SELECT (SELECT count(*) FROM shicai.conversation), (SELECT count(*) FROM shicai.message),
                       count(*), count(*) FILTER (WHERE state='success'), count(DISTINCT subject_mac)
                  FROM shicai.ai_request
            """).fetchone()
            if totals != (0, 0, 5, 5, 1):
                raise RuntimeError(f"Unexpected temporary history or accounting data: {totals}")
        if suite == "preferences":
            state = conn.execute("""
                SELECT memory_enabled, memory_version,
                       (SELECT count(*) FROM shicai.preference),
                       (SELECT count(*) FROM shicai.conversation),
                       (SELECT count(*) FROM shicai.message),
                       (SELECT count(*) FROM shicai.ai_request),
                       (SELECT count(*) FROM shicai.ai_request WHERE state='success'),
                       (SELECT count(DISTINCT subject_mac) FROM shicai.ai_request)
                FROM shicai.app_user
            """).fetchone()
            if state != (False, 10, 0, 1, 4, 5, 5, 1):
                raise RuntimeError(f"Unexpected preference state: {state}")
        if suite == "provider":
            totals = conn.execute("""
                SELECT (SELECT count(*) FROM shicai.message),
                       (SELECT count(*) FROM shicai.ai_request), count(*)
                FROM shicai.message WHERE role='assistant' AND cards->0->'result'->>'simulated'='false'
                    AND NOT (cards->0->'suggestion' ? 'provider_consent')
            """).fetchone()
            if totals != (2, 1, 1):
                raise RuntimeError("Unexpected assistant source, consent retention or accounting")
        if suite in ("questions", "follow-ups"):
            totals = conn.execute("""
                SELECT (SELECT count(*) FROM shicai.conversation), (SELECT count(*) FROM shicai.message),
                       (SELECT count(*) FROM shicai.ai_request WHERE state='success'),
                       count(*) FILTER (WHERE role='user' AND body='自然语言提问' AND cards='[]'::jsonb),
                       count(*) FILTER (WHERE role='assistant' AND cards->0->'result'->>'action'='ask'
                           AND cards->0->'result'->>'simulated'='false'
                           AND cards->0->'suggestion'->>'message'=''
                           AND NOT (cards->0->'suggestion' ?| ARRAY['provider_consent','question_consent',
                               'reference_consent','reference','edit','context_id'])
                           AND NOT (cards->0->'result' ? 'reference')),
                       count(*) FILTER (WHERE (body || cards::text) ~
                           '中奖走势|最近5期|过去7期|短期内出现|为什么刚才|把上一注|把刚才的')
                  FROM shicai.message
            """).fetchone()
            expected = (1, 4, 3, 2, 2, 0) if suite == "questions" else (1, 8, 6, 4, 4, 0)
            if totals != expected:
                raise RuntimeError(f"Unexpected question or consent retention: {totals}")
        if suite == "conversations":
            totals = conn.execute("""
                SELECT (SELECT count(*) FROM shicai.conversation), (SELECT count(*) FROM shicai.message),
                       (SELECT count(*) FROM shicai.preference), (SELECT count(*) FROM shicai.mark),
                       (SELECT count(*) FROM shicai.app_user WHERE memory_enabled OR memory_version<>0),
                       (SELECT count(*) FROM shicai.pick WHERE origin='ai'),
                       count(*), count(*) FILTER (WHERE state='success'), count(DISTINCT subject_mac)
                  FROM shicai.ai_request
            """).fetchone()
            if totals != (0, 0, 0, 0, 0, 1, 6, 6, 1):
                raise RuntimeError(f"Unexpected conversation or accounting data: {totals}")
        if suite in ("rollout", "boundaries"):
            marks, receipts = conn.execute("""
                SELECT (SELECT count(*) FROM shicai.mark), (SELECT count(*) FROM shicai.import_receipt)
            """).fetchone()
            if marks != 2 or receipts != (4 if suite == "rollout" else 0):
                raise RuntimeError(f"Unexpected trial marks or receipts: {marks}, {receipts}")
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
    if suite == "temporary-memory":
        print(f"{browser} OK: A30/A31, 2 devices, 2 accounts, 5 metered requests, 0 stored messages")
    elif suite == "preferences":
        print(f"{browser} OK: A09/A17/A24, 2 devices, 10 memory changes, 5 requests, memory off and empty")
    elif suite == "conversations":
        print(f"{browser} OK: A13/A25, 2 devices, 6 metered requests, 1 confirmed pick, no history after deletion")
    elif suite == "provider":
        print(f"{browser} OK: A13, consent, isolated replay, 1 stored card, no saved consent")
    elif suite == "questions":
        print(f"{browser} OK: I08, 2 ordinary answers, 1 temporary answer, no stored questions or consents")
    elif suite == "follow-ups":
        print(f"{browser} OK: I09, 4 ordinary answers, 2 temporary answers, no stored references or consents")
    elif suite == "boundaries":
        print(f"{browser} OK: A13/A18, 2 sheets, 6 picks, 1 draft, 2 analyses, 2 marks")
    elif suite == "rollout":
        print(f"{browser} OK: staged access and recovery, 2 accounts, 0 sessions, 2 picks, 4 imports")
    elif suite == "deletion":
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
        check_imports: str | None = None, check_retry: str | None = None, check_deletion: str | None = None,
        check_rollout: str | None = None, check_boundaries: str | None = None, stage: Stage = "off",
        conversations: bool = False, check_conversations: str | None = None, check_preferences: str | None = None,
        check_temporary_memory: str | None = None, provider_check: str | None = None,
        question_check: str | None = None, follow_up_check: str | None = None, **trial_flags):
    suites = {"account": check, "sheets": check_sheets, "imports": check_imports,
              "retry": check_retry, "deletion": check_deletion, "rollout": check_rollout,
              "boundaries": check_boundaries, "conversations": check_conversations, "preferences": check_preferences,
              "temporary-memory": check_temporary_memory, "provider": provider_check, "questions": question_check,
              "follow-ups": follow_up_check}
    suite, browser = next(((name, engine) for name, engine in suites.items() if engine), (None, None))
    if suite in ("conversations", "preferences", "temporary-memory", "provider", "questions", "follow-ups"):
        conversations = True
    elif browser and conversations:
        raise ValueError("Use --check-conversations, --check-preferences or --check-temporary-memory for this trial")
    public = WEB / ("dist-conversation" if conversations else "dist-sync")
    if not (public / "index.html").is_file() or public.is_symlink():
        raise RuntimeError("Build the trial first with npm --prefix web run build:" +
                           ("conversation" if conversations else "account"))
    with socket.socket() as sock, temporary_postgres(pg_bin) as cluster:
        sock.bind(("127.0.0.1", 0 if browser else port))
        origin = "http://127.0.0.1:" + str(sock.getsockname()[1])
        with patch.dict(os.environ, SHICAI_MIGRATION_DSN=cluster.dsn()):
            command.upgrade(Config(str(API / "alembic.ini")), "0007_reports" if conversations else "0004_imports")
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
        rollout = AccountRollout("write" if browser and not check_rollout else stage)
        runtime = quota = None
        if conversations:
            from app.assistant_pg import PostgresLedger
            from app.assistant_quota import QuotaService

            settings = argparse.Namespace(**trial_flags)
            runtime = trial_runtime(settings, enabled=True)
            quota = QuotaService(PostgresLedger(sheets.pool), settings.policy)
        app = create_app(trial_feed(cluster), auth=auth, sheets=sheets, rollout=rollout,
                         conversations=conversations, assistant=runtime, quota=quota)
        if check_boundaries or check_conversations or provider_check:
            # Verify the browser omits credentials on the wire, independently
            # of the replay handlers (which never inspect account identity).
            @app.middleware("http")
            async def require_anonymous_replay(request, call_next):
                if request.url.path.startswith("/api/v1/replay/") and any(
                    key in request.headers for key in ("cookie", "x-csrf-token", "authorization")
                ):
                    return Response(status_code=403)
                return await call_next(request)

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
                browser_check(browser, cluster, origin, inbox, suite=suite, rollout=rollout)
            else:
                print(f"Local preview: {origin}/\nSimulated inbox: {inbox}\n"
                      f"Account stage: {rollout.stage}. Type off, login, import or write, then refocus the page.\n"
                      "Type cutoff to close 2026142, then reveal to publish it. Ctrl+C to stop and discard.", flush=True)
                if conversations:
                    print(COMMANDS, flush=True)
                while worker.is_alive():
                    try:
                        action = input().strip()
                        if conversations and operator_command(app, action):
                            continue
                        if action in OPERATIONS:
                            rollout.set_stage(action)
                            print(f"Account stage: {rollout.stage}. Refocus the page.", flush=True)
                        elif action == "cutoff":
                            publish_trial(cluster, cutoff=True)
                            print("2026142 closed. Refresh the page to select 2026143.", flush=True)
                        elif action == "reveal":
                            try:
                                publish_trial(cluster, reveal=True)
                                print("2026142 published. Refresh to try replay.", flush=True)
                            except ValueError as error:
                                print(error, flush=True)
                        else:
                            print(f"Account stage: {rollout.stage}. Use off, login, import, write, cutoff or reveal.", flush=True)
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
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    add_trial_options(parser, account=True)
    parser.add_argument("--pg-bin", required=True, type=Path)
    parser.add_argument("--port", type=int, default=5188)
    parser.add_argument("--conversations", action="store_true", help="Serve the isolated account conversation build")
    checks = parser.add_mutually_exclusive_group()
    checks.add_argument("--stage", choices=OPERATIONS, default="off", help="Initial interactive trial stage")
    checks.add_argument("--check", choices=("chrome", "webkit"), help="Run the A16 browser checks and exit")
    checks.add_argument("--check-sheets", choices=("chrome", "webkit"), help="Check account sheets and sync")
    checks.add_argument("--check-imports", choices=("chrome", "webkit"), help="Check guest preview and draft conflicts")
    checks.add_argument("--check-retry", choices=("chrome", "webkit"), help="Check per-item receipts and interrupted imports")
    checks.add_argument("--check-deletion", choices=("chrome", "webkit"), help="Check history deletion across devices")
    checks.add_argument("--check-rollout", choices=("chrome", "webkit"), help="Check staged access and recovery")
    checks.add_argument("--check-boundaries", choices=("chrome", "webkit"), help="Check account replay and cutoff")
    checks.add_argument("--check-conversations", choices=("chrome", "webkit"), help="Check ordinary and temporary chats")
    checks.add_argument("--check-preferences", choices=("chrome", "webkit"), help="Check account preference isolation")
    checks.add_argument("--check-temporary-memory", choices=("chrome", "webkit"), help="Check temporary read-only grants")
    args = parser.parse_args()
    if args.deepseek and any(key.startswith("check") and value for key, value in vars(args).items()):
        parser.error("自动浏览器回归只能使用模拟器")
    validate_trial(parser, args)
    run(**vars(args))
