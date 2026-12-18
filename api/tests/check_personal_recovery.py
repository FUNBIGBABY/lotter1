"""Offline Windows rehearsal for L07. Only temporary databases and synthetic records."""

import argparse
import ctypes
import json
import os
import socket
from contextlib import contextmanager
from ctypes import wintypes
from pathlib import Path
from tempfile import TemporaryDirectory
from time import perf_counter
from unittest.mock import patch
from uuid import uuid4

import httpx
import pytest

from app import deepseek_budget
from app.draw_monitor import DrawMonitor
from tests.native_postgres import API
from tests.personal_backup import create_backup, list_backups, restore_backup
from tests.personal_storage import TABLES, StorageError, personal_storage
from tests.rehearse_batch4 import inventory
from tests.serve_live import PUBLIC, synthetic_pages
from tests.serve_personal import make_site, personal_assistant, running_site


class Counters(ctypes.Structure):
    """PROCESS_MEMORY_COUNTERS_EX. PrivateUsage excludes shared pages."""

    _fields_ = [
        ("cb", wintypes.DWORD), ("PageFaultCount", wintypes.DWORD),
        *((name, ctypes.c_size_t) for name in (
            "PeakWorkingSetSize", "WorkingSetSize", "QuotaPeakPagedPoolUsage", "QuotaPagedPoolUsage",
            "QuotaPeakNonPagedPoolUsage", "QuotaNonPagedPoolUsage", "PagefileUsage",
            "PeakPagefileUsage", "PrivateUsage",
        )),
    ]


def private_bytes(pid):
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    memory = kernel.K32GetProcessMemoryInfo
    memory.argtypes = [wintypes.HANDLE, ctypes.POINTER(Counters), wintypes.DWORD]
    handle = kernel.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        counters = Counters(ctypes.sizeof(Counters))
        if not memory(handle, ctypes.byref(counters), counters.cb):
            raise ctypes.WinError(ctypes.get_last_error())
        return counters.PrivateUsage
    finally:
        kernel.CloseHandle(handle)


def memory_sample(cluster):
    # Sample this postmaster and the backends of this specific temporary
    # instance, excluding the measurement connection and unrelated services.
    parent = int((cluster.data / "postmaster.pid").read_text(encoding="utf8").splitlines()[0])
    with cluster.connect("postgres") as conn:
        pids = {pid for pid, in conn.execute("SELECT pid FROM pg_stat_activity WHERE pid <> pg_backend_pid()")}
        pids.add(parent)
        db = sum(private_bytes(pid) for pid in pids)
    python = private_bytes(os.getpid())
    return dict(python_private_mib=round(python / 2**20, 1), pg_processes=len(pids),
                pg_private_mib=round(db / 2**20, 1), total_private_mib=round((python + db) / 2**20, 1))


def elapsed(start):
    return round((perf_counter() - start) * 1000)


def snapshot(storage):
    with storage.cluster.connect() as conn, conn.transaction():
        conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        result = inventory(conn)
    assert result.keys() == TABLES
    return result


@contextmanager
def site(pg_bin, root, metrics, *, assistant=None):
    started = perf_counter()
    with socket.socket() as sock, personal_storage(pg_bin, root, live=True) as storage:
        sock.bind(("127.0.0.1", 0))
        origin = f"http://127.0.0.1:{sock.getsockname()[1]}"
        draws = DrawMonitor(storage.cluster, download=synthetic_pages)
        if storage.fresh:
            assert draws.check()
        assert draws.status().verified_count == 100
        api = make_site(storage, origin, assistant or personal_assistant(False), updates=draws, public=PUBLIC)
        with running_site(api, sock) as worker, httpx.Client(
            base_url=origin + "/api/v1/", headers={"Origin": origin}, trust_env=False, timeout=10,
        ) as client:
            state = client.get("state").raise_for_status().json()
            assert state["source"] == "snapshot" and state["current_issue"]
            metrics["start_ms"] = elapsed(started)
            yield storage, client, state
            stopping = perf_counter()
        assert not worker.is_alive()
    metrics["stop_ms"] = elapsed(stopping)
    assert not (root / "cluster" / "postmaster.pid").exists()


def login(client):
    response = client.get("session", headers={"X-Shicai-Personal": "1"}).raise_for_status()
    assert response.headers["X-Shicai-Storage"] == "live"
    client.headers["X-CSRF-Token"] = response.json()["csrf"]


def seed(client, state):
    login(client)
    code = state["current_issue"]["code"]
    pick = dict(reds=[1, 6, 8, 12, 19, 33], blue=7)
    write = dict(**pick, origin="manual", request_id=str(uuid4()), base_version=0)
    result = client.post(f"me/issues/{code}/picks", json=write).raise_for_status().json()
    assert not result["replayed"] and len(result["sheet"]["picks"]) == 1
    draft = dict(pick=dict(reds=[8, 16], blue=None), locked=dict(reds=[8], blue=None),
                 excluded=dict(reds=[], blues=[7]))
    start, end = state["history_from"], state["latest_draw"]["code"]
    mark = dict(id=str(uuid4()), kind="circle", a=dict(code=end, color="red", n=8))
    for dest, value in (
        ("drafts/" + code, dict(draft, origin="manual")),
        ("favorites/" + str(uuid4()), dict(pick, name="演练")),
        ("analyses/" + code, dict(startCode=start, endCode=end, connected=True, marks=[mark])),
    ):
        client.put("me/" + dest, json=dict(base_version=0, request_id=str(uuid4()), value=value)).raise_for_status()
    pref = "me/preferences"
    settings = client.get(pref).raise_for_status().json()
    enabled = client.put(pref, json=dict(base_version=settings["version"], enabled=True)).raise_for_status().json()
    change = dict(base_version=enabled["version"], items=[dict(color="red", num=5, choice="keep")])
    prefs = client.put(pref, json=change).raise_for_status().json()
    request = dict(issue=code, generation=state["generation"], from_issue=start, to_issue=end,
                   action="complete", draft_version=1, count=3, draft=draft)
    body = dict(mode="ordinary", suggestion=request, conversation_id=None, base_version=0,
                memory_version=prefs["version"])
    reply = client.post("me/conversations/suggest", json=body,
                        headers={"Idempotency-Key": str(uuid4())}).raise_for_status().json()
    assert reply["result"]["simulated"] and len(reply["result"]["candidates"]) == 3
    return write, reply


def exercise(pg_bin, folder):
    root = folder / "live"
    assert deepseek_budget.DB_PATH.parent == folder
    ledger = deepseek_budget.DeepSeekBudget()
    assert ledger.snapshot()["attempts"] == 0
    metrics = dict(first={}, restart={}, recovered={})
    with site(pg_bin, root, metrics["first"]) as (storage, client, state):
        assert storage.fresh
        owner = storage.owner_id
        code = state["current_issue"]["code"]
        write, reply = seed(client, state)
        with pytest.raises(StorageError):
            create_backup(pg_bin, root)
        assert not list_backups(root)
        original = snapshot(storage)
        for name in ("pick", "draft", "favorite", "mark", "preference", "conversation", "ai_request", "auth_session"):
            assert original[name][0] == 1, name
        assert original["message"][0] == 2
        # The 100-row UI window may also contain a pending issue after cut-off.
        metrics["verified_draws"] = original["draw_revision"][0]
        assert metrics["verified_draws"] == 100
        metrics["rows"] = sum(n for n, _ in original.values())
        started = perf_counter()
        for _ in range(20):
            assert client.get(f"me/issues/{code}").raise_for_status().json()["picks"]
        metrics["twenty_sequential_sheet_reads_ms"] = elapsed(started)
        metrics["after_reads"] = memory_sample(storage.cluster)

    started = perf_counter()
    backup = create_backup(pg_bin, root)
    metrics["backup_ms"] = elapsed(started)
    assert list_backups(root) == [backup] and backup.is_file()
    metrics["backup_bytes"] = backup.stat().st_size
    # Advance a disposable ledger after backup. Restoring personal data must
    # never reverse accounting. The provider is not loaded or contacted.
    ledger.settle(ledger.reserve(), prompt_tokens=1, completion_tokens=1)
    accounting = ledger.snapshot()
    assert accounting["attempts"] == accounting["success"] == 1
    with site(pg_bin, root, metrics["restart"]) as (storage, client, _):
        assert not storage.fresh and storage.owner_id == owner and snapshot(storage) == original
        with pytest.raises(StorageError):
            restore_backup(pg_bin, root, backup)
        login(client)
        client.put(f"me/favorites/{uuid4()}", json=dict(
            request_id=str(uuid4()), base_version=0,
            value=dict(name="备份后", reds=[2, 3, 5, 6, 7, 9], blue=8),
        )).raise_for_status()
        changed = snapshot(storage)
        assert changed["favorite"][0] == 2

    # Tamper with the disposable archive in place so the rejection exercises
    # content verification rather than a filename or location guard.
    with backup.open("r+b") as stream:
        offset = metrics["backup_bytes"] // 2
        stream.seek(offset)
        byte = stream.read(1)
        stream.seek(offset)
        stream.write(bytes([byte[0] ^ 1]))
    with pytest.raises(StorageError):
        restore_backup(pg_bin, root, backup)
    with personal_storage(pg_bin, root, live=True) as storage:
        assert storage.owner_id == owner and snapshot(storage) == changed
    with backup.open("r+b") as stream:
        stream.seek(offset)
        stream.write(byte)

    started = perf_counter()
    previous = restore_backup(pg_bin, root, backup)
    metrics["restore_ms"] = elapsed(started)
    assert previous and previous != root and previous.resolve().is_relative_to(folder)
    with site(pg_bin, root, metrics["recovered"]) as (storage, client, _):
        restored = snapshot(storage)
        assert storage.owner_id == owner and not storage.fresh
        assert restored["auth_session"][0] == 0
        for name in TABLES - {"auth_session"}:
            assert restored[name] == original[name], name
        metrics["matching_table_digests"] = len(TABLES) - 1
        login(client)
        replay = client.post(f"me/issues/{code}/picks", json=write).raise_for_status().json()
        assert replay["replayed"] and len(replay["sheet"]["picks"]) == 1
        convo = client.get("me/conversations/" + reply["conversation"]["id"]).raise_for_status().json()
        assert convo["turns"][0]["result"]["candidates"] == reply["result"]["candidates"]
        assert client.get("me/preferences").raise_for_status().json()["items"] == reply["memory"]["applied"]
    with personal_storage(pg_bin, previous, live=True) as old:
        assert old.owner_id == owner and snapshot(old) == changed
    assert ledger.snapshot() == accounting and backup.is_file()
    return metrics


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--pg-bin", type=Path, required=True)
    args = parser.parse_args()
    if not __debug__ or os.name != "nt" or PUBLIC.is_symlink() or not (PUBLIC / "index.html").is_file():
        raise SystemExit("Run on Windows with assertions enabled and a built live frontend.")
    work = API / "var"
    work.mkdir(exist_ok=True)
    with TemporaryDirectory(dir=work, prefix="check-recovery-") as tmp:
        folder = Path(tmp).resolve()
        with patch.object(deepseek_budget, "DB_PATH", folder / deepseek_budget.DB_PATH.name):
            metrics = exercise(args.pg_bin.resolve(), folder)
    print(json.dumps(metrics, indent=2))


if __name__ == "__main__":
    main()
