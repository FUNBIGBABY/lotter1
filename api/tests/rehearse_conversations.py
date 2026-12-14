"""Exercise I04 through ASGI with three sessions and disposable loopback PostgreSQL 16."""

import argparse
import asyncio
import json
import os
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import httpx
from alembic import command
from alembic.config import Config

from app.account_rollout import AccountRollout
from app.assistant_models import MockAdapter
from app.assistant_pg import PostgresLedger
from app.assistant_quota import Policy, QuotaService
from app.assistant_runtime import AssistantRuntime
from app.auth import AuthService, masked
from app.auth_store import AuthStore
from app.main import create_app
from app.models import BEIJING
from app.sheet_store import SheetStore
from tests.native_postgres import API, temporary_postgres
from tests.rehearse_auth import elapse
from tests.rehearse_batch4 import inventory
from tests.serve_account import publish_trial, trial_feed

ORIGIN = "http://127.0.0.1:8011"
CHATS = "me/conversations"
QUOTA = CHATS + "/quota"
REQUEST = json.loads((API / "examples/assistant.json").read_bytes())
ISSUE = REQUEST["issue"]
LIMIT = 44


def body(response, status=200):
    assert response.status_code == status, (response.status_code, response.json().get("error"))
    assert response.headers["cache-control"] == "no-store"
    data = response.json()
    assert data["request_id"] == response.headers["x-request-id"]
    return data


def error(response, status, code):
    data = body(response, status)
    assert set(data) == {"request_id", "error"} and data["error"]["code"] == code, data["error"]


def device(app):
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=ORIGIN + "/api/v1/",
                             headers={"Origin": ORIGIN})


async def login(http, email, inbox, owner):
    http.headers["X-CSRF-Token"] = body(await http.get("session"))["csrf"]
    error(await http.get(CHATS), 403, "SESSION_CHANGED")
    challenge = body(await http.post("auth/code", json={"email": email}))["challenge_id"]
    verified = body(await http.post("auth/verify", json={"challenge_id": challenge, "code": inbox.pop(email)}))
    if "registration_token" in verified:
        verified = body(await http.post("auth/register", json={"registration_token": verified["registration_token"]}))
    assert verified["email"] == masked(email)
    http.headers["X-CSRF-Token"] = verified["csrf"]
    elapse(owner, challenge)


async def suggest(http, chat=None, *, temporary=False, key=None, **changes):
    payload = dict(mode="temporary" if temporary else "ordinary", suggestion=REQUEST | changes,
                   conversation_id=chat["id"] if chat else None, base_version=chat["version"] if chat else 0)
    return await http.post(CHATS + "/suggest", headers={"Idempotency-Key": str(key or uuid4())}, json=payload)


@asynccontextmanager
async def generating(adapter, http, chat):
    """Pause one call after admission. Other sessions can still send, delete or sign out."""
    started, release = asyncio.Event(), asyncio.Event()
    original = adapter.generate

    async def blocked(context):
        started.set()
        await release.wait()
        return await original(context)

    try:
        with patch.object(adapter, "generate", blocked):
            task = asyncio.create_task(suggest(http, chat))
            await asyncio.wait_for(started.wait(), 8)
        yield task
    finally:
        release.set()
        await asyncio.wait_for(task, 8)


def records(owner):
    """Compare every table's row count and digest except the accounting ledger."""
    snapshot = inventory(owner)
    del snapshot["ai_request"]
    return snapshot


async def isolation(owner, phone, laptop, other, gate, runtime):
    assert body(await phone.get(QUOTA))["remaining"] == LIMIT
    gate.set_stage("import")
    error(await laptop.get(CHATS), 503, "ACCOUNT_PAUSED")
    error(await suggest(phone), 503, "ACCOUNT_PAUSED")
    gate.set_stage("write")
    runtime.set_enabled(False)
    error(await suggest(phone), 503, "ASSISTANT_DISABLED")
    runtime.set_enabled(True)
    error(await suggest(phone, message="生日 1998-08-16"), 422, "INVALID_QUERY")
    assert owner.execute("SELECT count(*) FROM shicai.ai_request").fetchone() == (0,)

    # A rejected reply must roll back both the prompt and the new conversation.
    before = records(owner)
    owner.execute("ALTER TABLE shicai.message ADD CONSTRAINT reject_reply CHECK (role <> 'assistant')")
    try:
        error(await suggest(phone), 503, "CONVERSATION_UNAVAILABLE")
    finally:
        owner.execute("ALTER TABLE shicai.message DROP CONSTRAINT reject_reply")
    assert records(owner) == before
    key = uuid4()
    first = body(await suggest(phone, key=key))
    chat = first["conversation"]
    assert chat["version"] == 1 and chat["title"]
    error(await suggest(laptop, key=key), 409, "REQUEST_COMPLETED")
    assert body(await laptop.get(QUOTA))["remaining"] == LIMIT - 1
    assert body(await laptop.get(CHATS))["items"] == [chat]
    path = CHATS + "/" + chat["id"]
    original = body(await laptop.get(path))["turns"]
    assert len(original) == 1 and original[0]["result"] == first["result"]
    assert original[0]["suggestion"]["draft"] == REQUEST["draft"]

    # Same masked email, different identity. A reused request key is independent.
    assert body(await other.get(CHATS))["items"] == []
    error(await other.get(path), 404, "CONVERSATION_NOT_FOUND")
    error(await other.delete(path + "?version=1"), 404, "CONVERSATION_NOT_FOUND")
    error(await suggest(other, chat), 404, "CONVERSATION_NOT_FOUND")
    error(await other.get(path, headers={"X-CSRF-Token": phone.headers["X-CSRF-Token"]}), 403, "SESSION_CHANGED")
    assert body(await suggest(other, key=key, temporary=True))["conversation"] is None
    assert body(await other.get(QUOTA))["remaining"] == LIMIT - 1
    return chat, original[0]


async def history(owner, adapter, phone, laptop, chat, first):
    path = CHATS + "/" + chat["id"]
    async with generating(adapter, phone, chat) as pending:
        winner = body(await suggest(laptop, chat, action="analyze", draft=None))
    error(pending.result(), 409, "VERSION_CONFLICT")
    error(await phone.delete(path + "?version=1"), 409, "VERSION_CONFLICT")
    chat = winner["conversation"]
    assert chat["version"] == 2 and winner["result"]["candidate"] is None
    assert body(await phone.get(QUOTA))["remaining"] == LIMIT - 2
    for version in range(3, 22):
        chat = body(await suggest(laptop, chat, variant=version))["conversation"]
        assert chat["version"] == version
    page = body(await phone.get(path))
    assert [t["version"] for t in page["turns"]] == list(range(2, 22))
    assert page["turns"][0]["result"] == winner["result"] and page["next_before"] == 2
    older = body(await phone.get(path + "?before=2"))
    assert older["turns"] == [first] and older["next_before"] is None
    assert owner.execute("SELECT memory_enabled, memory_version FROM shicai.app_user").fetchall() == [(False, 0)] * 2

    created = [body(await suggest(phone))["conversation"] for _ in range(20)]
    page = body(await laptop.get(CHATS))
    assert len(page["items"]) == 20 and page["next_offset"] == 20
    assert {item["id"] for item in page["items"]} == {item["id"] for item in created}
    older = body(await laptop.get(CHATS + "?offset=20"))
    assert older["items"] == [chat] and older["next_offset"] is None
    return chat, created[-1]


async def temporary(owner, phone, laptop):
    # Give the account a previously saved preference. I04 must not touch it.
    owner.execute("""
        UPDATE shicai.app_user SET memory_enabled=true,memory_version=1 WHERE email_key='alice@example.invalid'
    """)
    owner.execute("""
        INSERT INTO shicai.preference SELECT id,'blue',16,'keep',now()
        FROM shicai.app_user WHERE memory_enabled
    """)
    before = records(owner)
    owner.execute("REVOKE SELECT ON shicai.preference, shicai.conversation, shicai.message FROM shicai_app")
    try:
        replies = [body(await suggest(phone, temporary=True, variant=i)) for i in (0, 1)]
    finally:
        owner.execute("GRANT SELECT ON shicai.preference, shicai.conversation, shicai.message TO shicai_app")
    assert all(item["conversation"] is None for item in replies)
    selected, discarded = (item["result"]["candidate"] for item in replies)
    assert selected != discarded and selected["blue"] == 1
    assert records(owner) == before
    assert body(await laptop.get(QUOTA))["remaining"] == 1
    # Only this separate explicit account action can promote a proposal.
    path = "me/issues/" + ISSUE
    pick = dict(request_id=str(uuid4()), base_version=0, origin="ai", **selected)
    body(await phone.post(path + "/picks", json=pick))
    saved, = body(await laptop.get(path))["picks"]
    assert saved == dict(id=saved["id"], origin="ai", **selected)
    return saved


async def finish(cluster, owner, adapter, phone, laptop, chat, remove, saved):
    path = CHATS + "/" + remove["id"]
    async with generating(adapter, phone, remove) as pending:
        assert body(await laptop.delete(path + "?version=1"))["id"] == remove["id"]
    error(pending.result(), 404, "CONVERSATION_NOT_FOUND")
    error(await phone.get(path), 404, "CONVERSATION_NOT_FOUND")
    async with generating(adapter, phone, chat) as pending:
        body(await phone.delete("session"))
    error(pending.result(), 403, "SESSION_CHANGED")
    error(await phone.get(CHATS), 403, "SESSION_CHANGED")
    # Close the issue after generation and settlement, while the history write
    # waits for a concurrent transaction. Old replies must still be rejected.
    with owner.transaction():
        owner.execute("SELECT FROM shicai.conversation WHERE id=%s FOR UPDATE", (chat["id"],))
        pending = asyncio.create_task(suggest(laptop, chat))
        async with asyncio.timeout(8):
            while not owner.execute("""
                SELECT EXISTS (SELECT FROM pg_locks
                    WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid)))
            """).fetchone()[0]:
                if pending.done():
                    raise RuntimeError("Conversation write finished before acquiring its row lock")
                await asyncio.sleep(0.02)
        publish_trial(cluster, cutoff=True)
    error(await pending, 409, "STALE_ISSUE")
    assert body(await laptop.get(QUOTA))["remaining"] == 1

    path = CHATS + "/" + chat["id"]
    continued = body(await suggest(laptop, chat, generation=2, issue="2026143", to_issue=ISSUE))
    assert continued["conversation"]["version"] == 22
    page = body(await laptop.get(path))
    assert [t["result"]["issue"] for t in page["turns"]] == [ISSUE] * 19 + ["2026143"]
    error(await suggest(laptop, temporary=True, generation=2, issue="2026143"), 429, "QUOTA_EXHAUSTED")

    before = records(owner)
    body(await laptop.delete(path + "?version=22"))
    after = records(owner)
    assert {k for k in before if before[k] != after[k]} == {"conversation", "message"}
    assert after["conversation"][0] == 19 and after["message"][0] == 38
    assert body(await laptop.get("me/issues/" + ISSUE))["picks"] == [saved]
    assert body(await laptop.get("me/history"))["items"][0]["count"] == 1
    assert owner.execute("""
        SELECT count(DISTINCT subject_mac), count(*) FILTER (WHERE state='success'),
               count(*) FILTER (WHERE charged_units IS NULL) FROM shicai.ai_request
    """).fetchone() == (2, LIMIT + 1, 0)


async def exercise(cluster):
    inbox, secret = {}, os.urandom(32)
    auth = AuthService(store=AuthStore(cluster.dsn("shicai_auth"), secret), origin=ORIGIN,
                       secret=secret, deliver=inbox.__setitem__)
    sheets = SheetStore(cluster.dsn("shicai_app"), os.urandom(32))
    # Pin only the quota clock to avoid a midnight reset during the rehearsal.
    now = datetime.now(BEIJING)
    quota = QuotaService(PostgresLedger(sheets.pool), Policy(guest_limit=LIMIT), clock=lambda: now)
    gate, adapter = AccountRollout("write"), MockAdapter()
    runtime = AssistantRuntime(adapter, enabled=True, max_concurrency=2, timeout_seconds=15)
    app = create_app(trial_feed(cluster), auth=auth, sheets=sheets, rollout=gate, assistant=runtime,
                     conversations=True, quota=quota)
    with cluster.connect() as owner:
        async with app.router.lifespan_context(app), device(app) as phone, device(app) as laptop, device(app) as other:
            await login(phone, "alice@example.invalid", inbox, owner)
            await login(laptop, "alice@example.invalid", inbox, owner)
            await login(other, "anna@example.invalid", inbox, owner)
            chat, first = await isolation(owner, phone, laptop, other, gate, runtime)
            chat, remove = await history(owner, adapter, phone, laptop, chat, first)
            saved = await temporary(owner, phone, laptop)
            await finish(cluster, owner, adapter, phone, laptop, chat, remove, saved)


def rehearse(binaries: Path) -> dict:
    if not __debug__:
        raise RuntimeError("Run without Python optimization so that assertions remain enabled")
    with temporary_postgres(binaries) as cluster:
        with patch.dict(os.environ, SHICAI_MIGRATION_DSN=cluster.dsn()):
            command.upgrade(Config(str(API / "alembic.ini")), "0006_quota")
        publish_trial(cluster)
        asyncio.run(exercise(cluster))
    return dict(account_isolation=True, concurrent_version=True, rollback=True, paginated_history=True,
                in_flight_deletion=True, logout=True, cutoff=True, quota_exhausted=True,
                temporary_messages=0, confirmed_picks=1, preferences_preserved=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-bin", required=True, type=Path)
    print(json.dumps(rehearse(parser.parse_args().pg_bin), indent=2))
