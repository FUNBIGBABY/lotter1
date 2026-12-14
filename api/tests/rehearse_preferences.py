"""I05 account preferences, exercised through ASGI against a disposable PostgreSQL 16."""

import argparse
import asyncio
import json
import os
from contextlib import asynccontextmanager, contextmanager
from datetime import datetime
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from alembic import command
from alembic.config import Config

from app.account_rollout import AccountRollout
from app.assistant_models import MockAdapter
from app.assistant_pg import PostgresLedger
from app.assistant_quota import Policy, QuotaService
from app.assistant_runtime import AssistantRuntime
from app.auth import AuthService
from app.auth_store import AuthStore
from app.main import create_app
from app.models import BEIJING
from app.sheet_store import SheetStore
from tests.native_postgres import API, temporary_postgres
from tests.rehearse_batch4 import inventory
from tests.rehearse_conversations import CHATS, ORIGIN, QUOTA, REQUEST, body, device, error, login, records
from tests.serve_account import publish_trial, trial_feed

PREFS = "me/preferences"
KEEP8 = dict(color="red", num=8, choice="keep")
KEEP16 = dict(color="red", num=16, choice="keep")
SKIP3 = dict(color="red", num=3, choice="exclude")
LIKE23 = dict(color="red", num=23, choice="like")
BLUE = dict(color="blue", num=5, choice="keep")


def draft(*, keep=(), lock=(), exclude=()):
    return dict(pick=dict(reds=list(keep), blue=None), locked=dict(reds=list(lock), blue=None),
                excluded=dict(reds=list(exclude), blues=[]))


async def send(http, version=None, *, chat=None, temporary=False, confirm=False, action="complete", **rules):
    payload = dict(mode="temporary" if temporary else "ordinary", memory_version=version, confirm_locked=confirm,
                   conversation_id=chat["id"] if chat else None, base_version=chat["version"] if chat else 0,
                   suggestion=REQUEST | dict(action=action, draft=None if action == "analyze" else draft(**rules)))
    return await http.post(CHATS + "/suggest", json=payload, headers={"Idempotency-Key": str(uuid4())})


async def update(http, version, **fields):
    return await http.put(PREFS, json=dict(base_version=version, **fields))


def state(response, version, enabled, items):
    data = body(response)
    assert data == dict(request_id=data["request_id"], version=version, enabled=enabled, items=items)


@contextmanager
def forbid_preferences(owner):
    # RLS returning no rows would not prove that disabled/temporary flows skipped all access.
    owner.execute("REVOKE SELECT, INSERT, UPDATE (choice, confirmed_at), DELETE ON shicai.preference FROM shicai_app")
    try:
        yield
    finally:
        owner.execute("GRANT SELECT, INSERT, UPDATE (choice, confirmed_at), DELETE ON shicai.preference TO shicai_app")


async def opt_in(owner, phone, laptop, other, gate):
    gate.set_stage("import")
    error(await phone.get(PREFS), 503, "ACCOUNT_PAUSED")
    error(await update(laptop, 0, enabled=True), 503, "ACCOUNT_PAUSED")
    gate.set_stage("write")
    wrong = {"X-CSRF-Token": other.headers["X-CSRF-Token"]}
    error(await phone.get(PREFS, headers=wrong), 403, "SESSION_CHANGED")
    error(await laptop.put(PREFS, headers=wrong, json=dict(base_version=0, enabled=True)), 403, "SESSION_CHANGED")

    # A17/A24. A previous one-off number and a saved chat do not opt the account into memory.
    with forbid_preferences(owner):
        state(await phone.get(PREFS), 0, False, [])
        error(await update(phone, 0, items=[KEEP8]), 409, "MEMORY_DISABLED")
        error(await send(phone, 0), 409, "MEMORY_DISABLED")
        first = body(await send(phone, keep=[8]))
        assert first["memory"] is None and 8 in first["result"]["candidate"]["reds"]
        path = CHATS + "/" + first["conversation"]["id"]
        assert body(await laptop.get(path))["turns"][0]["result"] == first["result"]
        resumed = body(await send(laptop, chat=first["conversation"], action="analyze"))
        assert resumed["memory"] is None and resumed["conversation"]["version"] == 2
    state(await update(phone, 0, enabled=True), 1, True, [])
    state(await update(phone, 1, items=[KEEP16]), 2, True, [KEEP16])
    state(await laptop.get(PREFS), 2, True, [KEEP16])
    before = inventory(owner)
    body(await laptop.delete(path + "?version=2"))
    after = inventory(owner)
    assert {key for key in before if after[key] != before[key]} == {"conversation", "message"}
    state(await phone.get(PREFS), 2, True, [KEEP16])

    # Identical masked emails must not conflate account data, even with matching versions.
    state(await other.get(PREFS), 0, False, [])
    state(await update(other, 0, enabled=True), 1, True, [])
    state(await update(other, 1, items=[BLUE]), 2, True, [BLUE])
    state(await laptop.get(PREFS), 2, True, [KEEP16])


async def override_and_rollback(owner, phone, laptop):
    rules = [SKIP3, KEEP8, KEEP16, LIKE23, BLUE]
    state(await update(laptop, 2, items=list(reversed(rules))), 3, True, rules)
    before = inventory(owner)
    error(await send(phone, 2), 409, "MEMORY_VERSION_CONFLICT")
    error(await send(phone, 3, temporary=True), 422, "INVALID_QUERY")
    error(await send(phone, 3, action="analyze"), 422, "INVALID_QUERY")
    error(await send(phone, 3, keep=[3], lock=[3]), 409, "MEMORY_LOCK_CONFLICT")
    assert inventory(owner) == before

    confirmed = body(await send(phone, 3, keep=[3], lock=[3], confirm=True))
    assert confirmed["memory"]["skipped"] == [SKIP3]
    assert 3 in confirmed["result"]["candidate"]["reds"]
    # A09. A single-turn exclusion supersedes keep, without mutating future requests.
    once = body(await send(laptop, 3, exclude=[8]))
    memory = once["memory"]
    assert memory["version"] == 3 and memory["skipped"] == [KEEP8]
    assert memory["applied"] == [SKIP3, KEEP16, LIKE23, BLUE]
    ticket = once["result"]["candidate"]
    assert not {3, 8}.intersection(ticket["reds"]) and {16, 23}.issubset(ticket["reds"]) and ticket["blue"] == 5
    again = body(await send(phone, 3, action="suggest"))
    assert 8 in again["result"]["candidate"]["reds"] and again["memory"]["skipped"] == []
    state(await laptop.get(PREFS), 3, True, rules)

    # Reject a valid replacement inside the database, after the transaction has begun.
    before = inventory(owner)
    owner.execute("ALTER TABLE shicai.preference ADD CONSTRAINT reject_nine CHECK (num <> 9)")
    try:
        error(await update(phone, 3, items=[KEEP8 | {"num": 9}]), 503, "PREFERENCE_UNAVAILABLE")
    finally:
        owner.execute("ALTER TABLE shicai.preference DROP CONSTRAINT reject_nine")
    assert inventory(owner) == before
    state(await laptop.get(PREFS), 3, True, rules)

    # Even enabled accounts cannot leak the remembered exclusion into an I04 temporary conversation.
    before = records(owner)
    with forbid_preferences(owner):
        temp = body(await send(phone, temporary=True, keep=[3]))
        assert temp["memory"] is None and temp["conversation"] is None and 3 in temp["result"]["candidate"]["reds"]
    assert records(owner) == before
    return CHATS + "/" + once["conversation"]["id"], memory


@asynccontextmanager
async def generating(adapter, phone, version):
    started, release = asyncio.Event(), asyncio.Event()
    generate = adapter.generate

    async def blocked(context):
        started.set()
        await release.wait()
        return await generate(context)

    try:
        with patch.object(adapter, "generate", blocked):
            pending = asyncio.create_task(send(phone, version))
            await asyncio.wait_for(started.wait(), 8)
        yield pending
    finally:
        release.set()
        await asyncio.wait_for(pending, 8)


async def concurrent(owner, adapter, phone, laptop, path, memory):
    # One of the two simultaneous replacements must fail. Neither may merge silently.
    competing = ([KEEP8], [KEEP16])
    replies = await asyncio.gather(update(phone, 3, items=competing[0]), update(laptop, 3, items=competing[1]))
    winner = [reply.status_code for reply in replies].index(200)
    state(replies[winner], 4, True, competing[winner])
    error(replies[1 - winner], 409, "MEMORY_VERSION_CONFLICT")
    state(await phone.get(PREFS), 4, True, competing[winner])

    before = inventory(owner)["message"]
    remaining = body(await phone.get(QUOTA))["remaining"]
    async with generating(adapter, phone, 4) as pending:
        state(await update(laptop, 4, items=[BLUE]), 5, True, [BLUE])
    error(pending.result(), 409, "MEMORY_VERSION_CONFLICT")
    async with generating(adapter, phone, 5) as pending:
        state(await update(laptop, 5, enabled=False), 6, False, [])
    error(pending.result(), 409, "MEMORY_DISABLED")
    assert inventory(owner)["message"] == before
    assert body(await phone.get(QUOTA))["remaining"] == remaining
    with forbid_preferences(owner):
        state(await phone.get(PREFS), 6, False, [])
        error(await update(phone, 6, items=[]), 409, "MEMORY_DISABLED")
        error(await send(phone, 6), 409, "MEMORY_DISABLED")
        assert body(await send(phone))["memory"] is None
    state(await update(phone, 6, enabled=True), 7, True, [BLUE])
    state(await update(phone, 7, items=[]), 8, True, [])
    # Old cards keep their original explanation. Opening them cannot restore deleted preferences.
    old, = body(await laptop.get(path))["turns"]
    assert old["memory"] == memory and 8 not in old["result"]["candidate"]["reds"]
    assert old["suggestion"]["draft"] == draft(exclude=[8])
    state(await laptop.get(PREFS), 8, True, [])


async def logout_during_write(owner, phone, laptop):
    # Make logout happen after request authentication but before the account lock is granted.
    with owner.transaction():
        owner.execute("SELECT FROM shicai.app_user WHERE email_key='alice@example.invalid' FOR UPDATE")
        pending = asyncio.create_task(update(phone, 8, items=[KEEP8]))
        async with asyncio.timeout(8):
            while not owner.execute("""
                SELECT EXISTS (SELECT FROM pg_locks
                    WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid)))
            """).fetchone()[0]:
                if pending.done():
                    raise RuntimeError("Preference write did not reach the account lock")
                await asyncio.sleep(0.02)
        body(await phone.delete("session"))
    error(await pending, 403, "SESSION_CHANGED")
    state(await laptop.get(PREFS), 8, True, [])


async def exercise(cluster):
    inbox, secret = {}, os.urandom(32)
    auth = AuthService(store=AuthStore(cluster.dsn("shicai_auth"), secret), origin=ORIGIN,
                       secret=secret, deliver=inbox.__setitem__)
    sheets = SheetStore(cluster.dsn("shicai_app"), os.urandom(32))
    now = datetime.now(BEIJING)
    quota = QuotaService(PostgresLedger(sheets.pool), Policy(guest_limit=20), clock=lambda: now)
    gate, adapter = AccountRollout("write"), MockAdapter()
    runtime = AssistantRuntime(adapter, enabled=True, timeout_seconds=15)
    app = create_app(trial_feed(cluster), auth=auth, sheets=sheets, rollout=gate, assistant=runtime,
                     conversations=True, quota=quota)
    with cluster.connect() as owner:
        async with app.router.lifespan_context(app), device(app) as phone, device(app) as laptop, device(app) as other:
            phone.headers["X-CSRF-Token"] = body(await phone.get("session"))["csrf"]
            error(await phone.get(PREFS), 403, "SESSION_CHANGED")
            error(await update(phone, 0, items=[KEEP8]), 403, "SESSION_CHANGED")
            await login(phone, "alice@example.invalid", inbox, owner)
            await login(laptop, "alice@example.invalid", inbox, owner)
            await login(other, "anna@example.invalid", inbox, owner)
            await opt_in(owner, phone, laptop, other, gate)
            path, memory = await override_and_rollback(owner, phone, laptop)
            await concurrent(owner, adapter, phone, laptop, path, memory)
            await logout_during_write(owner, phone, laptop)
            state(await other.get(PREFS), 2, True, [BLUE])


def rehearse(binaries: Path) -> dict:
    if not __debug__:
        raise RuntimeError("Run without Python optimization so that assertions remain enabled")
    with temporary_postgres(binaries) as cluster:
        with patch.dict(os.environ, SHICAI_MIGRATION_DSN=cluster.dsn()):
            command.upgrade(Config(str(API / "alembic.ini")), "0006_quota")
        publish_trial(cluster)
        asyncio.run(exercise(cluster))
    return dict(accounts=2, sessions=3, opt_in=True, cross_device=True, one_shot_override=True,
                rollback=True, temporary_isolation=True, stale_reply_rejected=True, logout_during_write=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-bin", required=True, type=Path)
    print(json.dumps(rehearse(parser.parse_args().pg_bin), indent=2))
