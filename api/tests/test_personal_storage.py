"""Storage lifecycle guards exercised without connecting to a local installation."""

from types import SimpleNamespace
from unittest.mock import MagicMock, Mock
from uuid import uuid4

import pytest

from tests import personal_storage as local


@pytest.fixture
def runner(tmp_path, monkeypatch):
    def init(cluster):
        cluster.data.mkdir()
        for name in ("PG_VERSION", "postgresql.conf", "postgresql.auto.conf", "pg_hba.conf"):
            (cluster.data / name).write_text(name)

    state = SimpleNamespace(root=tmp_path / "personal", bin=tmp_path / "bin",
                            start=Mock(), stop=Mock(), provision=Mock(), verify=Mock())
    state.launch = lambda: local.personal_storage(state.bin, state.root)
    monkeypatch.setattr(local.Cluster, "check_version", Mock())
    monkeypatch.setattr(local.Cluster, "initialize", init)
    monkeypatch.setattr(local.Cluster, "start_server", state.start)
    monkeypatch.setattr(local.Cluster, "stop", state.stop)
    monkeypatch.setattr(local, "_provision", state.provision)
    monkeypatch.setattr(local, "_verify", state.verify)
    return state


@pytest.mark.parametrize("live", [False, True])
def test_live_and_demonstration_clusters_are_not_interchangeable(runner, live):
    with local.personal_storage(runner.bin, runner.root, live=live) as first:
        assert first.live is live
    with pytest.raises(local.StorageError, match="身份"), local.personal_storage(
            runner.bin, runner.root, live=not live):
        pytest.fail("must refuse a different draw source before pg_ctl")
    runner.start.assert_called_once()
    runner.provision.assert_called_once()


def test_only_first_open_provisions_and_only_one_process_can_own_the_store(runner):
    with runner.launch() as first:
        assert first.fresh and len(first.sheet_secret) == 32
        with pytest.raises(local.StorageError, match="重复启动"), runner.launch():
            pytest.fail("must hold the lock until after server shutdown")
        runner.start.assert_called_once()
        runner.stop.assert_not_called()
    runner.stop.assert_called_once()
    with runner.launch() as second:
        assert not second.fresh
        assert second.owner_id == first.owner_id
        assert second.sheet_secret == first.sheet_secret
        assert second.cluster.passwords == first.cluster.passwords
        assert len(set(second.cluster.passwords.values())) == len(second.cluster.passwords)
    assert runner.stop.call_count == runner.verify.call_count == 2
    runner.provision.assert_called_once_with(first)


@pytest.mark.parametrize("file", [
    "identity.key", "cluster/shicai.id", "cluster/PG_VERSION", "cluster/pg_hba.conf",
    "cluster/postgresql.conf", "cluster/postgresql.auto.conf", "cluster/postmaster.pid",
])
def test_changed_marker_or_settings_cannot_start_or_overwrite_a_cluster(runner, file):
    with runner.launch():
        pass
    path = runner.root / file
    path.write_bytes(b"x" * 32)
    with pytest.raises(local.StorageError), runner.launch():
        pytest.fail("must reject corrupt files and running clusters before pg_ctl")
    assert path.read_bytes() == b"x" * 32
    runner.start.assert_called_once()
    runner.stop.assert_called_once()
    runner.provision.assert_called_once()


@pytest.mark.parametrize("item", ["foreign.txt", "cluster/PG_VERSION", "identity.key"])
def test_existing_unrecognized_or_incomplete_directory_is_not_initialized(runner, item):
    path = runner.root / item
    path.parent.mkdir(parents=True)
    path.write_bytes(b"original")
    with pytest.raises(local.StorageError), runner.launch():
        pytest.fail("must never provision over existing files")
    assert path.read_bytes() == b"original"
    runner.start.assert_not_called()
    runner.stop.assert_not_called()
    runner.provision.assert_not_called()


def test_failed_migration_or_validation_stops_server_and_never_reseeds(runner):
    runner.provision.side_effect = Exception("sensitive DSN")
    with pytest.raises(local.StorageError) as exc, runner.launch():
        pytest.fail("migration failure must stop before yielding")
    assert "sensitive" not in str(exc.value)
    runner.verify.side_effect = local.StorageError("incomplete")
    with pytest.raises(local.StorageError, match="incomplete"), runner.launch():
        pytest.fail("must verify the original database on every restart")
    assert runner.start.call_count == runner.stop.call_count == 2
    runner.provision.assert_called_once()


def test_user_exception_is_not_hidden_and_lock_is_released(runner):
    with pytest.raises(ValueError, match="caller"), runner.launch():
        raise ValueError("caller")
    with runner.launch() as stored:
        assert not stored.fresh
    assert runner.stop.call_count == 2


@pytest.mark.parametrize("defect", ["schema", "tables", "owner", "email", "missing", "several", "feed"])
def test_reopening_checks_the_original_profile_and_publication_without_writing(monkeypatch, defect):
    cluster = MagicMock()
    conn = cluster.connect.return_value.__enter__.return_value
    owner = uuid4()
    rows = [(owner, local.PROFILE)]
    users = {
        "owner": [(uuid4(), local.PROFILE)], "email": [(owner, "another@example.invalid")],
        "missing": [], "several": rows + [(uuid4(), "another@example.invalid")],
    }.get(defect, rows)
    tables = local.TABLES - ({"mark"} if defect == "tables" else set())
    version = "other" if defect == "schema" else local.REVISION
    conn.execute.return_value.fetchall.side_effect = [
        [(version,)], [(table,) for table in tables], users,
    ]
    monkeypatch.setattr(local, "read_snapshot", Mock(return_value=None if defect == "feed" else Mock()))
    with pytest.raises(local.StorageError):
        local._verify(local.PersonalStorage(cluster, False, owner, b"x" * 32))
    statements = [call.args[0] for call in conn.execute.call_args_list]
    assert "READ ONLY" in statements[0]
    assert all(statement.startswith("SELECT") for statement in statements[1:])
