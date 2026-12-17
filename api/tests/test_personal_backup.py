"""Use only temporary workspaces, including for the Windows DPAPI round trip."""

import os
import stat
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock
from zipfile import ZipFile, ZipInfo

import pytest

from app.publication import exclusive
from tests import personal_backup as backup
from tests import personal_storage as local
from tests.personal_storage import StorageError


@pytest.fixture
def workspace(tmp_path, monkeypatch):
    def initialize(cluster):
        (cluster.data / "global").mkdir(parents=True)
        (cluster.data / "base" / "123").mkdir(parents=True)
        (cluster.data / "pg_wal" / "archive_status").mkdir(parents=True)
        for name in ("PG_VERSION", "postgresql.conf", "postgresql.auto.conf", "pg_hba.conf", "global/pg_control"):
            (cluster.data / name).write_bytes(name.encode())
        (cluster.data / "base" / "123" / "987").write_bytes(b"before")

    if os.name != "nt":
        monkeypatch.setattr(backup, "protect", lambda data, **kw: data)
    monkeypatch.setattr(local.Cluster, "check_version", Mock())
    monkeypatch.setattr(local.Cluster, "initialize", initialize)
    monkeypatch.setattr(local.Cluster, "start_server", Mock())
    monkeypatch.setattr(local.Cluster, "stop", Mock())
    monkeypatch.setattr(local.Cluster, "connect", MagicMock())
    monkeypatch.setattr(local, "_provision", Mock())
    monkeypatch.setattr(local, "_verify", Mock())
    monkeypatch.setattr(backup, "_version", lambda _: b"same-version")
    monkeypatch.setattr(backup.subprocess, "run", Mock(return_value=SimpleNamespace(
        stdout=b"Database cluster state:               shut down\r\n")))
    root = tmp_path / "live"
    pg = tmp_path / "pg"
    with local.personal_storage(pg, root, live=True):
        pass
    return pg, root


def test_same_profile_rehearsal_only_archives_stopped_cluster_and_key(workspace):
    pg, root = workspace
    record = Path("cluster/base/123/987")
    identity = (root / "identity.key").read_bytes()
    (root / "server.log").write_text("log")
    (root.parent / "deepseek.key").write_bytes(b"never include")
    (root.parent / "deepseek-i07b.sqlite3").write_bytes(b"keep-current")
    assert backup.list_backups(root) == []
    first = backup.create_backup(pg, root)
    assert first.suffix == ".scbak"
    assert not local.Cluster.connect.called
    if os.name == "nt":
        assert b"identity.key" not in first.read_bytes()
    with ZipFile(BytesIO(backup._read(first))) as archive:
        assert archive.read("identity.key") == identity
        assert all(name == "identity.key" or name.startswith("cluster/") for name in archive.namelist())
    (root / record).write_bytes(b"later")
    second = backup.create_backup(pg, root)
    os.utime(first, (1000000000, 1000000000))
    (first.parent / "interrupted.tmp").touch()
    assert backup.list_backups(root) == [second, first]
    prior = backup.restore_backup(pg, root, first)
    assert prior.parent == root.parent and prior.name.startswith("live-before-")
    assert (prior / record).read_bytes() == b"later"
    assert (root / record).read_bytes() == b"before"
    assert (root / "identity.key").read_bytes() == identity
    assert (root / "cluster/pg_wal/archive_status").is_dir()
    assert not (root / "server.log").exists()
    assert (root.parent / "deepseek-i07b.sqlite3").read_bytes() == b"keep-current"
    local.Cluster.connect.assert_called_once_with("shicai_auth")
    local.Cluster.connect.return_value.__enter__.return_value.execute.assert_called_once_with(
        "DELETE FROM shicai.auth_session")
    assert local._verify.call_count == 2


def test_missing_root_restores_without_provisioning_another_profile(workspace):
    pg, root = workspace
    saved = backup.create_backup(pg, root)
    root.rename(root.parent / "prior")
    with pytest.raises(StorageError):
        backup.create_backup(pg, root)
    assert backup.restore_backup(pg, root, saved) is None
    assert local._provision.call_count == 1
    assert (root / "cluster/base/123/987").read_bytes() == b"before"


@pytest.mark.parametrize("guard", [exclusive, local.live_guard])
def test_legacy_and_outer_locks_block_both_operations(workspace, guard):
    pg, root = workspace
    saved = backup.create_backup(pg, root)
    with guard(root):
        with pytest.raises(StorageError):
            backup.create_backup(pg, root)
        with pytest.raises(StorageError):
            backup.restore_backup(pg, root, saved)
    assert backup.list_backups(root) == [saved]


@pytest.mark.parametrize("fault", ["truncated", "bit-flip", "profile", "version", "pid", "unclean",
                                    "source", "verify", "sessions", "rename", "outside"])
def test_failure_keeps_original_workspace(workspace, fault, monkeypatch):
    pg, root = workspace
    saved = backup.create_backup(pg, root)
    record = root / "cluster/base/123/987"
    record.write_bytes(b"current")
    if fault == "truncated":
        saved.write_bytes(saved.read_bytes()[:28])
    elif fault == "bit-flip":
        payload = bytearray(saved.read_bytes())
        payload[-30] ^= 1
        saved.write_bytes(payload)
    elif fault == "profile":
        with local.personal_storage(pg, root.parent / "other", live=True):
            pass
        saved = backup.create_backup(pg, root.parent / "other")
    elif fault == "version":
        monkeypatch.setattr(backup, "_version", lambda _: b"other-version")
    elif fault == "pid":
        (root / "cluster/postmaster.pid").touch()
    elif fault == "unclean":
        backup.subprocess.run.return_value.stdout = b"Database cluster state:    in production\n"
    elif fault == "source":
        (root / "cluster/pg_hba.conf").write_bytes(b"changed")
    elif fault == "verify":
        local._verify.side_effect = StorageError("failed verification")
    elif fault == "sessions":
        local.Cluster.connect.side_effect = RuntimeError("failed revoke")
    elif fault == "outside":
        saved = saved.rename(root.parent / saved.name)
    elif fault == "rename":
        rename = Path.rename

        def fail_install(path, dest):
            if path.name == "data" and dest == root:
                raise PermissionError("in use")
            return rename(path, dest)
        monkeypatch.setattr(Path, "rename", fail_install)
    if fault in ("pid", "unclean", "source"):
        with pytest.raises(StorageError):
            backup.create_backup(pg, root)
    with pytest.raises(StorageError):
        backup.restore_backup(pg, root, saved)
    assert record.read_bytes() == b"current"
    assert not list(root.parent.glob("live-before-*"))
    assert not list(root.parent.glob(".restore-*"))


@pytest.mark.parametrize("limit", ["PACKED", "EXPANDED", "ENTRIES"])
def test_size_limits_leave_no_visible_or_partial_backup(workspace, monkeypatch, limit):
    pg, root = workspace
    monkeypatch.setattr(backup, limit, 1)
    with pytest.raises(StorageError):
        backup.create_backup(pg, root)
    assert not backup.list_backups(root)


@pytest.mark.parametrize("links,reparse", [(2, 0), (1, stat.FILE_ATTRIBUTE_REPARSE_POINT)])
def test_linked_file_refused_and_no_plaintext_left(workspace, monkeypatch, links, reparse):
    pg, root = workspace
    # Creating hardlinks and junctions may require elevated Windows rights.
    lstat = Path.lstat

    def metadata(path):
        if path == root / "cluster" / "base" / "123" / "987":
            return SimpleNamespace(st_mode=stat.S_IFREG, st_nlink=links, st_file_attributes=reparse)
        return lstat(path)

    monkeypatch.setattr(Path, "lstat", metadata)
    with pytest.raises(StorageError):
        backup.create_backup(pg, root)
    assert not backup.list_backups(root)


def test_interrupted_exchange_preserves_original_even_when_rollback_is_blocked(workspace, monkeypatch):
    pg, root = workspace
    saved = backup.create_backup(pg, root)
    rename = Path.rename

    def fail_rename(path, dest):
        if dest == root:
            raise PermissionError("busy")
        return rename(path, dest)

    monkeypatch.setattr(Path, "rename", fail_rename)
    with pytest.raises(StorageError, match="live-before-"):
        backup.restore_backup(pg, root, saved)
    old, = root.parent.glob("live-before-*")
    assert not root.exists() and (old / "cluster/base/123/987").read_bytes() == b"before"
    assert saved.is_file()


@pytest.mark.parametrize("name", ["../other", "cluster/../other", "cluster/file:ads", "cluster/aux.txt",
                                  "cluster//name", "C:/file", "/cluster/file", "cluster/COM1", "cluster/.. ",
                                  "cluster/test.", "cluster/test\\path", "server.log", "cluster/postmaster.pid",
                                  "cluster/Foo", "cluster/symlink"])
def test_no_unsafe_or_duplicate_entries(tmp_path, name):
    raw = BytesIO()
    with ZipFile(raw, "w") as archive:
        archive.comment = b"v"
        for member in ["cluster/", "cluster/global/", "cluster/global/pg_control", "identity.key",
                       "cluster/shicai.id", "cluster/foo", name]:
            entry = ZipInfo(member)
            mode = stat.S_IFDIR if member.endswith("/") else stat.S_IFREG
            entry.external_attr = (stat.S_IFLNK if member.endswith("symlink") else mode) << 16
            archive.writestr(entry, b"")
    stage = tmp_path / "staging"
    stage.mkdir()
    with pytest.raises(StorageError):
        backup._unpack(raw.getvalue(), stage, b"v")
    assert not (tmp_path / "other").exists()
