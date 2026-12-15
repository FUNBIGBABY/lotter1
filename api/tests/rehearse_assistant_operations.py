"""A29 with a saved offline suggestion, account history, and disposable loopback PostgreSQL 16."""

import argparse
import asyncio
import json
import os
from datetime import datetime
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from alembic import command
from alembic.config import Config

from app.account_rollout import AccountRollout
from app.assistant_pg import PostgresLedger
from app.assistant_provider import local_adapter
from app.assistant_quota import QuotaService
from app.assistant_runtime import AssistantRuntime
from app.auth import AuthService
from app.auth_store import AuthStore
from app.main import create_app
from app.models import BEIJING
from app.sheet_store import SheetStore
from tests.native_postgres import API, temporary_postgres
from tests.rehearse_conversations import CHATS, ORIGIN, body, device, error, login, suggest
from tests.rehearse_history_deletion import CODE, ENDPOINT, NEXT
from tests.rehearse_sync import index
from tests.serve_account import publish_trial, trial_feed

REVISION = "0007_reports"
SHEET = "me/issues/" + CODE


async def save(http, path, value):
    data = dict(request_id=str(uuid4()), base_version=0, value=value)
    return body(await http.put(path, json=data))["change"]


async def circle(http, issue):
    mark = dict(id=str(uuid4()), kind="circle", a=ENDPOINT)
    drawing = dict(startCode=ENDPOINT["code"], endCode="2026141", connected=False, marks=[mark])
    change = await save(http, "me/analyses/" + issue, drawing)
    assert change["value"]["marks"] == [mark]
    return change


async def verify_deletion(cluster, http, runtime):
    provider = runtime.deepseek_budget is not None
    consent = {"provider_consent": "deepseek"} if provider else {}
    reply = body(await suggest(http, **consent))
    chat, result = reply["conversation"], reply["result"]
    assert result["simulated"] != provider and result["issue"] == CODE
    path = CHATS + "/" + chat["id"]
    turns = body(await http.get(path))["turns"]
    assert len(turns) == 1 and turns[0]["result"] == result
    assert not turns[0]["suggestion"].get("provider_consent")
    # The signature is issued on read, separately from the stored conversation.
    reference = turns[0]["result"].pop("reference", None)
    assert bool(reference) == provider

    # Merely generating a candidate must never save it as a confirmed pick.
    assert body(await http.get(SHEET))["picks"] == []
    candidate = result["candidate"]
    data = dict(request_id=str(uuid4()), base_version=0, origin="ai", **candidate)
    sheet = body(await http.post(SHEET + "/picks", json=data))["sheet"]
    pick, = sheet["picks"]
    assert pick == dict(id=pick["id"], origin="ai", **candidate)
    favorite_id = str(uuid4())
    favorite = await save(http, "me/favorites/" + favorite_id, dict(name="试用收藏", **candidate))
    first = await circle(http, CODE)
    publish_trial(cluster, cutoff=True)
    second = await circle(http, NEXT)
    item, = body(await http.get("me/history"))["items"]
    assert item["code"] == CODE and item["count"] == 1

    runtime.set_enabled(False)
    error(await suggest(http, **consent), 503, "ASSISTANT_DISABLED")
    deletion = dict(request_id=str(uuid4()), base_version=sheet["version"],
                    delete_analysis=True, analysis_version=first["version"])
    receipt = body(await http.request("DELETE", "me/history/" + CODE, json=deletion))
    assert receipt["delete_analysis"] and receipt["code"] == CODE
    assert body(await http.get("me/history"))["items"] == []
    assert body(await http.get(SHEET))["picks"] == []
    changes = index(body(await http.get("me/changes")))
    assert changes["sheet", CODE]["removed"]
    erased = changes["analysis", CODE]
    assert erased["removed"] and erased["history_deleted"] and erased["value"] is None
    assert changes["analysis", NEXT] == second
    assert changes["favorite", favorite_id] == favorite
    assert body(await http.get(CHATS))["items"] == [chat]
    disabled = body(await http.get(path))["turns"]
    assert disabled[0]["result"].pop("reference", None) is None
    assert disabled == turns
    if provider:
        runtime.set_enabled(True)
        restored = body(await http.get(path))["turns"]
        renewed = restored[0]["result"].pop("reference")
        assert renewed["token"] != reference["token"]
        assert renewed == {**reference, "token": renewed["token"]}
        assert restored == turns
        runtime.set_enabled(False)


async def exercise(cluster, runtime=None):
    inbox, secret = {}, os.urandom(32)
    auth = AuthService(store=AuthStore(cluster.dsn("shicai_auth"), secret), origin=ORIGIN,
                       secret=secret, deliver=inbox.__setitem__)
    sheets = SheetStore(cluster.dsn("shicai_app"), os.urandom(32))
    instant = datetime.now(BEIJING)
    quota = QuotaService(PostgresLedger(sheets.pool), clock=lambda: instant)
    runtime = runtime or AssistantRuntime(local_adapter(), enabled=True)
    app = create_app(trial_feed(cluster), auth=auth, sheets=sheets, rollout=AccountRollout("write"),
                     assistant=runtime, conversations=True, quota=quota)
    with cluster.connect() as owner:
        async with app.router.lifespan_context(app), device(app) as http:
            await login(http, "alice@example.invalid", inbox, owner)
            await verify_deletion(cluster, http, runtime)
            report = app.state.assistant_report.snapshot()
            assert report["scope"] == "account" and not report["enabled_now"]
            ledger, process = report["ledger"], report["http_process"]
            assert ledger["success"] == process["success"] == 1
            assert ledger["charged_units"] == 1 and ledger["held_units"] == 0
            assert process["requests"] == 2 and process["reasons"] == {"ASSISTANT_DISABLED": 1}


def rehearse(binaries: Path, *, runtime=None) -> dict:
    if not __debug__:
        raise RuntimeError("Run without Python optimization so that assertions remain enabled")
    with temporary_postgres(binaries) as cluster:
        with patch.dict(os.environ, SHICAI_MIGRATION_DSN=cluster.dsn()):
            command.upgrade(Config(str(API / "alembic.ini")), REVISION)
        publish_trial(cluster)
        asyncio.run(exercise(cluster, runtime))
    return dict(revision=REVISION, simulated=runtime is None or runtime.deepseek_budget is None,
                confirmed_picks_deleted=1, other_circle_preserved=True,
                favorite_preserved=True, conversation_preserved=True, successful_requests=1, disabled_requests=1)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-bin", required=True, type=Path)
    print(json.dumps(rehearse(parser.parse_args().pg_bin), indent=2))
