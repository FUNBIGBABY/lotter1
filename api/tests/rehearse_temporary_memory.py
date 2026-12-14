"""A30/A31 read-only temporary memory, using ASGI and disposable loopback PostgreSQL 16."""

import argparse
import asyncio
import json
import os
from contextlib import asynccontextmanager, contextmanager
from datetime import datetime
from pathlib import Path
from unittest.mock import patch
from uuid import UUID, uuid4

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
from tests.rehearse_preferences import BLUE, KEEP8, KEEP16, PREFS, draft, forbid_preferences, state, update
from tests.serve_account import publish_trial, trial_feed

ACCESS = CHATS + "/temporary-memory"
INVALID = "MEMORY_GRANT_INVALID"


async def grant(http, version, items):
    data = body(await http.post(ACCESS, json={}))
    token = data["temporary_grant"]
    assert UUID(token).version == 4 and 0 < data["expires_in"] <= 1800
    assert data["enabled"] and data["version"] == version and data["items"] == items
    return dict(temporary_grant=token, memory_version=version)


async def check(http, access, method="POST"):
    return await http.request(method, ACCESS, json={"temporary_grant": access["temporary_grant"]})


async def send(http, access, **rules):
    payload = dict(mode="temporary", conversation_id=None, base_version=0,
                   suggestion=REQUEST | dict(draft=draft(**rules)), **access)
    return await http.post(CHATS + "/suggest", json=payload, headers={"Idempotency-Key": str(uuid4())})


async def default_turn(owner, http):
    # A different tab can share the same authenticated session. Without its own
    # opt-in it must work even when the application cannot SELECT any preferences.
    with forbid_preferences(owner):
        reply = body(await send(http, {}))
        assert reply["conversation"] is None and reply["memory"] is None
        assert 16 not in reply["result"]["candidate"]["reds"]


@contextmanager
def read_only(owner):
    owner.execute("REVOKE INSERT, UPDATE (choice, confirmed_at), DELETE ON shicai.preference FROM shicai_app")
    owner.execute("REVOKE SELECT ON shicai.conversation, shicai.message FROM shicai_app")
    try:
        yield
    finally:
        owner.execute("GRANT SELECT ON shicai.conversation, shicai.message TO shicai_app")
        owner.execute("GRANT INSERT, UPDATE (choice, confirmed_at), DELETE ON shicai.preference TO shicai_app")


async def isolation(owner, phone, laptop, other):
    # A30. Only 16 is a saved preference. A request to keep 08 is one-off.
    before = records(owner)
    await default_turn(owner, phone)
    with read_only(owner):
        snapshot = inventory(owner)
        access = await grant(phone, 2, [KEEP16])
        for foreign in (laptop, other):
            error(await check(foreign, access), 409, INVALID)
            error(await check(foreign, access, "DELETE"), 409, INVALID)
            error(await send(foreign, access), 409, INVALID)
        error(await phone.post(ACCESS, json={"items": [KEEP8]}), 422, "INVALID_QUERY")
        error(await send(phone, access | {"items": [KEEP8]}), 422, "INVALID_QUERY")
        assert inventory(owner) == snapshot
        reply = body(await send(phone, access, keep=[8]))
        assert reply["conversation"] is None
        assert reply["memory"] == dict(version=2, applied=[KEEP16], skipped=[])
        assert {8, 16}.issubset(reply["result"]["candidate"]["reds"])
        assert access["temporary_grant"] not in json.dumps(reply)
        current = body(await check(phone, access))
        assert current["temporary_grant"] == access["temporary_grant"] and current["items"] == [KEEP16]
    await default_turn(owner, phone)
    assert records(owner) == before
    state(await laptop.get(PREFS), 2, True, [KEEP16])
    state(await other.get(PREFS), 2, True, [BLUE])
    return access


@asynccontextmanager
async def generating(adapter, phone, access, laptop, status, code):
    """Change authorization while the simulator is paused, then verify the slot was returned."""
    remaining = body(await laptop.get(QUOTA))["remaining"]
    started, release = asyncio.Event(), asyncio.Event()
    generate = adapter.generate

    async def blocked(context):
        started.set()
        await release.wait()
        return await generate(context)

    try:
        with patch.object(adapter, "generate", blocked):
            pending = asyncio.create_task(send(phone, access))
            await asyncio.wait_for(started.wait(), 8)
        assert body(await laptop.get(QUOTA))["pending"] == 1
        yield
    finally:
        release.set()
        await asyncio.wait_for(pending, 8)
    error(pending.result(), status, code)
    quota = body(await laptop.get(QUOTA))
    assert quota["pending"] == 0 and quota["remaining"] == remaining


async def revoke(owner, adapter, phone, laptop, access):
    # A31. Two chats can be open in the same login. Revocation targets only one.
    before = records(owner)
    sibling = await grant(phone, 2, [KEEP16])
    assert sibling != access
    async with generating(adapter, phone, access, laptop, 409, INVALID):
        assert body(await check(phone, access, "DELETE"))["revoked"]
    assert body(await check(phone, access, "DELETE"))["revoked"]
    with forbid_preferences(owner):
        error(await send(phone, access), 409, INVALID)
        error(await check(phone, access), 409, INVALID)
    await default_turn(owner, phone)
    assert body(await check(phone, sibling))["items"] == [KEEP16]
    assert body(await check(phone, sibling, "DELETE"))["revoked"]
    await default_turn(owner, phone)
    assert records(owner) == before


async def revoke_before_dispatch(owner, adapter, phone):
    # Hold the real ledger lock until the request has already read its rules.
    # Cancel before dispatch so it consumes neither a personal slot nor a model unit.
    access = await grant(phone, 2, [KEEP16])
    remaining = body(await phone.get(QUOTA))["remaining"]
    with patch.object(adapter, "generate", wraps=adapter.generate) as generate:
        with owner.transaction():
            owner.execute("SELECT pg_advisory_xact_lock(1936222563, 3)")
            pending = asyncio.create_task(send(phone, access))
            async with asyncio.timeout(8):
                while not owner.execute("""
                    SELECT EXISTS (SELECT FROM pg_locks WHERE locktype='advisory'
                        AND NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid)))
                """).fetchone()[0]:
                    if pending.done():
                        raise RuntimeError("Request finished before waiting on the ledger")
                    await asyncio.sleep(0.02)
            assert body(await check(phone, access, "DELETE"))["revoked"]
        error(await pending, 409, INVALID)
        generate.assert_not_called()
    assert body(await phone.get(QUOTA))["remaining"] == remaining


async def changes(owner, adapter, phone, laptop):
    access = await grant(phone, 2, [KEEP16])
    async with generating(adapter, phone, access, laptop, 409, "MEMORY_VERSION_CONFLICT"):
        state(await update(laptop, 2, items=[KEEP8]), 3, True, [KEEP8])
    access = await grant(phone, 3, [KEEP8])
    async with generating(adapter, phone, access, laptop, 409, "MEMORY_DISABLED"):
        state(await update(laptop, 3, enabled=False), 4, False, [])
    with forbid_preferences(owner):
        error(await phone.post(ACCESS, json={}), 409, "MEMORY_DISABLED")
    state(await update(laptop, 4, enabled=True), 5, True, [KEEP8])
    # Even knowing the new version must not turn an old grant into a fresh one.
    error(await send(phone, access | {"memory_version": 5}), 409, INVALID)
    return await grant(phone, 5, [KEEP8])


async def switch(owner, adapter, phone, laptop, access, inbox):
    async with generating(adapter, phone, access, laptop, 403, "SESSION_CHANGED"):
        body(await phone.delete("session"))
    error(await check(phone, access), 403, "SESSION_CHANGED")
    await login(phone, "anna@example.invalid", inbox, owner)
    error(await check(phone, access), 409, INVALID)
    error(await send(phone, access), 409, INVALID)
    state(await phone.get(PREFS), 2, True, [BLUE])
    state(await laptop.get(PREFS), 5, True, [KEEP8])
    assert body(await phone.get(CHATS))["items"] == body(await laptop.get(CHATS))["items"] == []
    assert owner.execute("""
        SELECT count(*), count(*) FILTER (WHERE state='success'),
               count(*) FILTER (WHERE state='failed' AND charged_units=1),
               count(*) FILTER (WHERE state='failed' AND charged_units=0),
               (SELECT count(*) FROM shicai.message)
        FROM shicai.ai_request
    """).fetchone() == (10, 5, 4, 1, 0)


async def exercise(cluster):
    inbox, secret = {}, os.urandom(32)
    auth = AuthService(store=AuthStore(cluster.dsn("shicai_auth"), secret), origin=ORIGIN,
                       secret=secret, deliver=inbox.__setitem__)
    sheets = SheetStore(cluster.dsn("shicai_app"), os.urandom(32))
    now = datetime.now(BEIJING)
    quota = QuotaService(PostgresLedger(sheets.pool), Policy(guest_limit=20), clock=lambda: now)
    adapter = MockAdapter()
    runtime = AssistantRuntime(adapter, enabled=True, timeout_seconds=15)
    app = create_app(trial_feed(cluster), auth=auth, sheets=sheets, rollout=AccountRollout("write"),
                     assistant=runtime, conversations=True, quota=quota)
    with cluster.connect() as owner:
        async with app.router.lifespan_context(app), device(app) as phone, device(app) as laptop, device(app) as other:
            await login(phone, "alice@example.invalid", inbox, owner)
            await login(laptop, "alice@example.invalid", inbox, owner)
            await login(other, "anna@example.invalid", inbox, owner)
            for http, item in ((laptop, KEEP16), (other, BLUE)):
                state(await update(http, 0, enabled=True), 1, True, [])
                state(await update(http, 1, items=[item]), 2, True, [item])
            access = await isolation(owner, phone, laptop, other)
            await revoke(owner, adapter, phone, laptop, access)
            await revoke_before_dispatch(owner, adapter, phone)
            access = await changes(owner, adapter, phone, laptop)
            await switch(owner, adapter, phone, laptop, access, inbox)


def rehearse(binaries: Path) -> dict:
    if not __debug__:
        raise RuntimeError("Run without Python optimization so that assertions remain enabled")
    with temporary_postgres(binaries) as cluster:
        with patch.dict(os.environ, SHICAI_MIGRATION_DSN=cluster.dsn()):
            command.upgrade(Config(str(API / "alembic.ini")), "0006_quota")
        publish_trial(cluster)
        asyncio.run(exercise(cluster))
    return dict(accounts=2, sessions=4, default_off=True, read_only=True, independent_grants=True,
                successful_requests=5, withheld_replies=4, canceled_before_dispatch=1, temporary_messages=0)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-bin", required=True, type=Path)
    print(json.dumps(rehearse(parser.parse_args().pg_bin), indent=2))
