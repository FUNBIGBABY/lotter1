"""Lifecycle and fail-closed controls, no user data, models or real servers."""

import os
import socket
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from app.publication import exclusive
from tests import desktop, recover_live
from tests.personal_storage import StorageError, live_guard, personal_storage


@pytest.fixture
def site(tmp_path, monkeypatch):
    monkeypatch.setattr(desktop, "binaries", Mock(return_value=tmp_path / "bin"))
    monkeypatch.setattr(desktop, "prepare_site", Mock())
    return desktop.Desktop(tmp_path / "live")


def test_swap_guard_survives_rename(site, tmp_path):
    site.root.mkdir()
    with live_guard(site.root):
        site.root.rename(tmp_path / "live-before-test")
        with pytest.raises(StorageError, match="使用中"), personal_storage(tmp_path, site.root, live=True):
            pytest.fail()
    with pytest.raises(StorageError, match="原库保留"), personal_storage(tmp_path, site.root, live=True):
        pytest.fail()
    assert not site.root.exists()


def test_duplicate_start_reuses_only_verified_instance(site, monkeypatch):
    ready = Mock(return_value=True)
    monkeypatch.setattr(desktop.Desktop, "ready", ready)
    with exclusive(site.worker_lock):
        desktop._publish(site.state, "a" * 32, "ready", "模拟")
        assert "已在运行" in site.start()
        ready.assert_called_once_with("a" * 32)
        ready.return_value = False
        with pytest.raises(StorageError):
            site.start()
        desktop.prepare_site.assert_not_called()


def test_wrong_http_instance_cannot_claim_ready(site, monkeypatch):
    client = Mock()
    response = client.getresponse.return_value
    response.status = 200
    response.getheader.return_value = "wrong"
    make = Mock(return_value=client)
    monkeypatch.setattr(desktop, "HTTPConnection", make)
    assert not site.ready("a" * 32)
    make.assert_called_once_with("127.0.0.1", 5199, timeout=2)
    client.close.assert_called_once()


@pytest.mark.parametrize("state", ["missing", "corrupt", "stopped", "run-id"])
def test_stop_never_contacts_foreign_process(site, state):
    with exclusive(site.worker_lock):
        if state == "corrupt":
            site.state.write_text("{")
        if state == "stopped":
            desktop._publish(site.state, "b" * 32, "stopped")
        if state == "run-id":
            desktop._publish(site.state, "../elsewhere", "ready")
        with pytest.raises(StorageError):
            site.stop()
        assert not list(site.control.glob("stop-*"))


def test_shutdown_only_success_after_clean_database_stop(site):
    site.stop()
    data = site.root / "cluster"
    data.mkdir(parents=True)
    (data / "postmaster.pid").touch()
    with pytest.raises(StorageError):
        site.stop()
    assert (data / "postmaster.pid").exists()


@pytest.mark.parametrize("restore,replies,approved", [
    (False, ["n"], False), (False, ["Y"], True),
    (True, [""], False), (True, ["1", "Y"], False), (True, ["1", "RESTORE"], True),
])
def test_maintenance_waits_for_consent_before_stopping(site, monkeypatch, restore, replies, approved):
    from tests import personal_backup

    path = site.root.parent / "example.scbak"
    path.touch()
    actions = Mock()
    monkeypatch.setattr(personal_backup, "list_backups", lambda root: [path])
    monkeypatch.setattr(personal_backup, "create_backup", actions.create)
    monkeypatch.setattr(personal_backup, "restore_backup", actions.restore)
    monkeypatch.setattr(desktop.Desktop, "stop", actions.stop)
    monkeypatch.setattr("builtins.input", Mock(side_effect=replies))
    with exclusive(site.worker_lock):
        site.maintain(restore)
    if not approved:
        assert not actions.mock_calls
    else:
        assert [call[0] for call in actions.mock_calls] == ["stop", "restore" if restore else "create"]
        if restore:
            actions.restore.assert_called_once_with(desktop.binaries(), site.root, path)


def test_prepare_site_rebuilds_missing_asset(tmp_path, monkeypatch):
    public = tmp_path / "dist-live"
    public.mkdir()
    for name in ("index.html", "vite.config.ts", "package.json", "package-lock.json"):
        (tmp_path / name).touch()
    (tmp_path / "node_modules").mkdir()
    (public / "assets").mkdir()
    asset = public / "assets" / "main.js"
    asset.touch()
    (public / "index.html").write_text('<script src="/assets/main.js"></script>')
    monkeypatch.setattr(desktop, "PUBLIC", public)
    monkeypatch.setattr(desktop.shutil, "which", lambda name: name)
    run = Mock(return_value=SimpleNamespace(returncode=0))
    monkeypatch.setattr(desktop.subprocess, "run", run)
    desktop.prepare_site()
    run.assert_not_called()
    asset.unlink()
    desktop.prepare_site()
    run.assert_called_once_with(["npm.cmd", "run", "build:live"], cwd=tmp_path, timeout=240)


def test_unexpected_failure_does_not_expose_exception(site, monkeypatch):
    monkeypatch.setattr(desktop.Desktop, "_run_site", Mock(side_effect=RuntimeError("private-path-or-key")))
    assert site.serve("a" * 32) == 1
    assert site.read()["phase"] == "error"
    assert "private" not in site.state.read_text()
    assert not site.active()


def test_bad_run_id_writes_nothing(site):
    with pytest.raises(StorageError):
        site.serve("../" + "c" * 30)
    assert not site.control.exists()


def test_tools_require_known_programs(tmp_path, monkeypatch):
    monkeypatch.setenv("SHICAI_PG_BIN", str(tmp_path))
    with pytest.raises(StorageError):
        desktop.binaries()
    for name in ("pg_ctl", "postgres", "pg_controldata"):
        (tmp_path / (name + ".exe")).touch()
    assert desktop.binaries() == tmp_path


def test_existing_key_cannot_create_a_paid_ledger(tmp_path, monkeypatch):
    from app import deepseek_budget, deepseek_trial

    key, ledger = tmp_path / "demo.key", tmp_path / "ledger.sqlite3"
    key.touch()
    monkeypatch.setattr(deepseek_trial, "KEY_FILE", key)
    monkeypatch.setattr(deepseek_budget, "DB_PATH", ledger)
    assert desktop.assistant().deepseek_budget is None
    assert not ledger.exists()


def test_offline_copy_requires_definite_pid_port_and_pg_ctl(site, monkeypatch):
    data = site.root / "cluster"
    data.mkdir(parents=True)
    cluster = SimpleNamespace(data=data, bin=site.root)
    path = data / "postmaster.pid"
    pid = f"42\n{data.as_posix()}\n1\n50991\n\n127.0.0.1\n\nready   \n".encode()
    absent = Mock(return_value=True)
    monkeypatch.setattr(recover_live, "_absent", absent)
    monkeypatch.setattr(recover_live.subprocess, "run", Mock(return_value=SimpleNamespace(returncode=0)))
    for changed in (b"42", pid.replace(b"ready", b"starting"), pid.replace(b"127.0.0.1", b"*"),
                    pid.replace(b"50991", b"65536"), pid.replace(b"cluster", b"other")):
        path.write_bytes(changed)
        with pytest.raises(StorageError):
            recover_live._stopped(cluster)
    absent.assert_not_called()
    path.write_bytes(pid)
    absent.return_value = False
    with pytest.raises(StorageError, match="进程"):
        recover_live._stopped(cluster)
    absent.return_value = True
    with pytest.raises(StorageError, match="停止"):
        recover_live._stopped(cluster)
    assert path.read_bytes() == pid


@pytest.mark.skipif(os.name != "nt", reason="Windows")
def test_current_pid_and_occupied_port_refused(site, monkeypatch):
    assert not recover_live._absent(os.getpid())
    monkeypatch.setattr(desktop, "recover_interrupted", Mock())
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        sock.listen()
        site = desktop.Desktop(site.root, sock.getsockname()[1])
        assert site.serve("1" * 32) == 1
        assert "端口" in site.read()["message"]
        desktop.recover_interrupted.assert_not_called()
        assert not site.root.exists()
