"""AI06/AI09 Windows rehearsal. Real backup format, synthetic draws, isolated model and ledger."""

import argparse
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

import httpx

from tests.check_deepseek import offline
from tests.check_personal_recovery import login, site
from tests.native_postgres import API
from tests.personal_backup import create_backup, restore_backup
from tests.serve_live import PUBLIC
from tests.serve_personal import personal_assistant

CHATS = "me/conversations"
PREFS = "me/preferences"
ORIGINAL = dict(reds=[1, 2, 3, 4, 5, 6], blue=1)


def respond(request):
    # Use identical numbers in independent groups to expose identity by value.
    body = json.loads(json.loads(request.content)["messages"][1]["content"])
    assert not {"plan", "set_id", "ticket_ids", "revision", "parent_revision", "token"} & body.keys()
    if body["action"] == "ask":
        assert body["editing"] and set(body["previous"]) == {"answer", "candidate"}
        assert body["previous"]["candidate"] == ORIGINAL
        assert body["required_reds"] == ORIGINAL["reds"] and body["excluded_blues"] == [1]
        assert body["required_blue"] in (7, 8, 9)
        result = dict(answer="只调整了蓝球。", candidate=dict(ORIGINAL, blue=body["required_blue"]))
    elif "count" in body:
        assert body["count"] == 3
        result = dict(candidate=None, candidates=[dict(ORIGINAL, blue=n) for n in range(1, 4)])
    else:
        assert body["action"] == "complete" and body["required_reds"] in ([], [5])
        result = dict(candidate=ORIGINAL, statistics=body["statistics"])
    message = dict(role="assistant", content=json.dumps(result))
    return httpx.Response(200, json=dict(
        model="deepseek-flash", choices=[dict(message=message, finish_reason="stop")],
        usage=dict(prompt_tokens=500, completion_tokens=60)))


def submit(client, state, chat=None, *, temporary=False, memory=None, ref=None, blue=None, count=None, status=200):
    empty = dict(reds=[], blue=None)
    suggestion = dict(
        issue=state["current_issue"]["code"], generation=state["generation"], draft_version=0,
        from_issue=state["history_from"], to_issue=state["latest_draw"]["code"],
        provider_consent="deepseek", agent_mode="smart", action="complete",
        draft=dict(pick=empty, locked=empty, excluded=dict(reds=[], blues=[])))
    if temporary:
        suggestion.update(context_id=str(uuid4()))
    if count:
        suggestion.update(count=count)
    if ref:
        suggestion.update(action="ask", reference=ref, reference_consent=True, question_consent=True,
                          analysis_consent=True, message=f"蓝球换成{blue:02}，其他不变",
                          edit=dict(color="blue", remove=1, replace_with=blue))
    body = dict(mode="temporary" if temporary else "ordinary", suggestion=suggestion, memory_version=memory,
                conversation_id=chat["id"] if chat else None, base_version=chat["version"] if chat else 0)
    response = client.post(CHATS + "/suggest", headers={"Idempotency-Key": str(uuid4())}, json=body)
    assert response.status_code == status, (response.status_code, response.json().get("error"))
    return response.json()


def history(client, chat):
    path = CHATS + "/" + chat["id"]
    page = client.get(path).raise_for_status().json()
    assert page["conversation"] == chat and page["next_before"] == 3
    older = client.get(path, params={"before": page["next_before"]}).raise_for_status().json()
    assert older["conversation"] == chat and older["next_before"] is None
    turns = older["turns"] + page["turns"]
    assert [t["version"] for t in turns] == list(range(1, 23))
    assert all(t["suggestion"]["message"] == "" and not t["suggestion"].get("reference") for t in turns)
    assert turns[2]["memory"]["applied"] and not turns[2]["result"]["reference"]
    results = [t["result"] for t in turns]
    assert results[1]["candidates"][1]["blue"] == 2 and len(set(results[1]["plan"]["ticket_ids"])) == 3
    assert len({r["plan"]["set_id"] for r in results[:20]}) == 20
    assert len({i for r in results[:20] for i in r["plan"]["ticket_ids"]}) == 22
    for i, blue in enumerate((7, 8), 2):
        child = results[i + 18]
        assert child["plan"] == dict(results[0]["plan"], revision=i, parent_revision=1)
        assert child["candidate"] == dict(ORIGINAL, blue=blue)
    return results


def seed(storage, client, state):
    single = submit(client, state)
    batch = submit(client, state, single["conversation"], count=3)
    chat = batch["conversation"]
    # Reproduce pre-AI06 message pairs in this disposable owner database.
    with storage.cluster.connect() as conn:
        changed = conn.execute("""
            UPDATE shicai.message SET cards=cards #- '{0,result,plan}'
            WHERE conversation_id=%s AND role='assistant'
        """, (chat["id"],))
        assert changed.rowcount == 2
    old = client.get(CHATS + "/" + chat["id"]).raise_for_status().json()["turns"]
    assert [t["result"]["plan"] for t in old] == [r["result"]["plan"] for r in (single, batch)]
    ref = old[0]["result"]["reference"]
    assert ref["plan"] == old[0]["result"]["plan"] and ref["plan"]["revision"] == 1

    prefs = client.get(PREFS).raise_for_status().json()
    for change in (dict(enabled=True), dict(items=[dict(color="red", num=5, choice="keep")])):
        prefs = client.put(PREFS, json=dict(change, base_version=prefs["version"])).raise_for_status().json()
    reply = submit(client, state, chat, memory=prefs["version"])
    assert reply["memory"]["applied"] and not reply["result"]["reference"]
    chat = reply["conversation"]
    client.put(PREFS, json=dict(base_version=prefs["version"], enabled=False)).raise_for_status()
    # The first two replies must be on an earlier page than their children.
    for _ in range(20 - chat["version"]):
        chat = submit(client, state, chat)["conversation"]
    for blue in (7, 8):
        chat = submit(client, state, chat, ref=ref, blue=blue)["conversation"]

    temp = submit(client, state, temporary=True)
    assert temp["conversation"] is None and temp["result"]["reference"]
    rejected = submit(client, state, chat, ref=temp["result"]["reference"], blue=7, status=409)
    assert rejected["error"]["code"] == "REFERENCE_UNAVAILABLE"
    assert client.get(CHATS).raise_for_status().json()["items"] == [chat]
    results = history(client, chat)
    assert [r["plan"] for r in results[:2]] == [t["result"]["plan"] for t in old]
    assert temp["result"]["plan"]["set_id"] not in {r["plan"]["set_id"] for r in results}
    return chat, results


def revise_legacy_batch(client, chat, batch):
    """Edit a pre-ID root on an older page without rewriting it or calling a model."""
    empty = dict(reds=[], blue=None)
    body = dict(conversation_id=chat["id"], base_version=chat["version"], source_version=2,
                source_plan=batch["plan"], issue=batch["issue"], generation=batch["generation"],
                current=dict(pick=empty, locked=empty, excluded=dict(reds=[], blues=[])))
    url = CHATS + "/revise"

    def replace(blue):
        return dict(body, position=2, edit=dict(color="blue", remove=2, replace_with=blue))

    # Duplicating the first ticket must roll back the header and the message pair.
    conflict = client.post(url, json=replace(1))
    assert conflict.status_code == 409 and conflict.json()["error"]["code"] == "BATCH_CONFLICT"
    edited = client.post(url, json=replace(9)).raise_for_status().json()
    result = edited["turn"]["result"]
    assert result["plan"] == dict(batch["plan"], revision=2, parent_revision=1)
    assert result["candidates"] == [dict(ORIGINAL, blue=n) for n in (1, 9, 3)]
    assert client.post(url, json=replace(8)).json()["error"]["code"] == "VERSION_CONFLICT"
    undo = dict(body, base_version=edited["conversation"]["version"], source_version=edited["turn"]["version"],
                source_plan=result["plan"], restore_version=2)
    assert client.post(url, json=dict(undo, restore_version=1)).json()["error"]["code"] == "REFERENCE_UNAVAILABLE"
    restored = client.post(url, json=undo).raise_for_status().json()
    assert restored["turn"]["result"]["plan"] == dict(batch["plan"], revision=3, parent_revision=2)
    assert restored["turn"]["result"]["candidates"] == batch["candidates"]
    page = client.get(CHATS + "/" + chat["id"], params={"before": 3}).raise_for_status().json()
    assert page["turns"][1]["result"] == batch
    return restored["conversation"]


def exercise(pg_bin, root):
    model = personal_assistant(False, provider_fixture=True, live=True)
    assert model.deepseek_budget.snapshot()["attempts"] == 0
    with site(pg_bin, root, {}, assistant=model) as (storage, client, state):
        assert storage.fresh
        login(client)
        chat, before = seed(storage, client, state)
    assert model.deepseek_budget.snapshot()["attempts"] == 23
    backup = create_backup(pg_bin, root)
    previous = restore_backup(pg_bin, root, backup)
    assert previous and previous.resolve().is_relative_to(root.parent)

    model = personal_assistant(False, provider_fixture=True, live=True)
    with site(pg_bin, root, {}, assistant=model) as (storage, client, state):
        assert not storage.fresh
        login(client)
        after = history(client, chat)
        assert [r["plan"] for r in before] == [r["plan"] for r in after]
        with storage.cluster.connect() as conn:
            # Reading and re-signing legacy cards must never rewrite their archived JSON.
            cards = conn.execute("""
                SELECT cards->0->'result' FROM shicai.message
                WHERE conversation_id=%s AND role='assistant' ORDER BY ordinal
            """, (chat["id"],)).fetchall()
            assert len(cards) == 22 and not any(row[0].get("reference") for row in cards)
            assert [i for i, (result,) in enumerate(cards) if "plan" not in result] == [0, 1]
        assert not client.get(PREFS).raise_for_status().json()["enabled"]
        stale = submit(client, state, chat, ref=before[0]["reference"], blue=9, status=409)
        assert stale["error"]["code"] == "REFERENCE_UNAVAILABLE"
        updated = submit(client, state, chat, ref=after[0]["reference"], blue=9)
        assert updated["result"]["plan"] == dict(before[0]["plan"], revision=4, parent_revision=1)
        current = revise_legacy_batch(client, updated["conversation"], after[1])
        path = CHATS + "/" + chat["id"]
        client.delete(path, params={"version": current["version"]}).raise_for_status()
        assert client.get(path).status_code == 404
        assert client.get(CHATS).raise_for_status().json()["items"] == []
        deleted = submit(client, state, updated["conversation"], ref=after[0]["reference"], blue=9, status=404)
        assert deleted["error"]["code"] == "CONVERSATION_NOT_FOUND"
        with storage.cluster.connect() as conn:
            assert conn.execute("SELECT count(*) FROM shicai.message").fetchone() == (0,)
    assert model.deepseek_budget.snapshot()["attempts"] == 24


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--pg-bin", type=Path, required=True)
    args = parser.parse_args()
    if not __debug__ or os.name != "nt" or PUBLIC.is_symlink() or not (PUBLIC / "index.html").is_file():
        raise SystemExit("Run on Windows with assertions enabled and a built live frontend.")
    work = API / "var"
    work.mkdir(exist_ok=True)
    with TemporaryDirectory(dir=work, prefix="check-plan-") as folder, offline(respond):
        exercise(args.pg_bin.resolve(), Path(folder).resolve() / "live")
    print("AI06/AI09 offline recovery passed: legacy IDs, branches, batch changes, rollback, isolation and deletion")


if __name__ == "__main__":
    main()
