"""Local personal workspace. Never recreate a partially present or mismatched database."""

import hmac
import os
import secrets
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass, field
from hashlib import sha256
from pathlib import Path
from unittest.mock import patch
from uuid import UUID

from alembic import command
from alembic.config import Config

from app.db_draws import read_snapshot
from app.publication import BusyError, exclusive
from tests.native_postgres import API, Cluster
from tests.serve_account import publish_trial

ROOT = API / "var" / "personal"
REVISION = "0007_reports"
PROFILE = "personal@example.invalid"
TABLES = set("""
    publication issue draw_revision app_user auth_challenge auth_session sheet pick draft favorite
    analysis mark change_log write_receipt import_receipt preference conversation message ai_request
""".split())


class StorageError(RuntimeError):
    """Setup failures safe to show in the launcher."""


@dataclass(frozen=True)
class PersonalStorage:
    cluster: Cluster
    fresh: bool
    owner_id: UUID
    sheet_secret: bytes = field(repr=False)
    live: bool = False


def _private_file(path: Path, data: bytes):
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())


def _validate_path(path: Path):
    if path.is_symlink() or path.is_junction() or path.resolve() != path.absolute():
        raise StorageError("个人库目录和文件不能使用链接。")


@contextmanager
def live_guard(root: Path) -> Iterator[None]:
    """The lock survives renaming the store during an offline restore."""
    directory = root.parent / ("." + root.name + "-guard")
    _validate_path(root)
    _validate_path(directory)
    _validate_path(directory / ".sync.lock")
    with ExitStack() as stack:
        try:
            stack.enter_context(exclusive(directory))
        except BusyError:
            raise StorageError("个人库正在使用中，请勿重复启动或同时备份、恢复。") from None
        yield


def _signature(cluster: Cluster, seed: bytes, live: bool = False) -> bytes:
    # Bind this key to the initialized cluster's launch settings before pg_ctl
    # ever opens a pre-existing data directory.
    mac = hmac.new(seed, b"shicai-live-v1" if live else b"shicai-personal-v1", "sha256")
    for name in ("PG_VERSION", "postgresql.conf", "postgresql.auto.conf", "pg_hba.conf"):
        path = cluster.data / name
        _validate_path(path)
        mac.update(sha256(path.read_bytes()).digest())
    return mac.digest()


def _open(cluster: Cluster, live: bool = False) -> PersonalStorage:
    root = cluster.root
    key = root / "identity.key"
    marker = cluster.data / "shicai.id"
    for path in (cluster.data, marker, key, root / "server.log"):
        _validate_path(path)
    if (cluster.data / "postmaster.pid").exists():
        raise StorageError("个人库仍有运行标记，请先确认原服务已正常退出。")
    fresh = not any(item.name != ".sync.lock" for item in root.iterdir())
    if fresh:
        seed = secrets.token_bytes(32)
    else:
        if not key.is_file() or key.stat().st_size != 32 or not marker.is_file():
            raise StorageError("个人库不完整或目录已被占用，请核对原数据和密钥。")
        seed = key.read_bytes()
        if not hmac.compare_digest(marker.read_bytes(), _signature(cluster, seed, live)):
            raise StorageError("个人库身份或配置不匹配，已停止启动。")

    # Independent role credentials and receipt keys survive a normal restart.
    def derive(label: str):
        return hmac.digest(seed, label.encode("ascii"), "sha256")

    cluster.passwords = {name: derive("postgres/" + name).hex() for name in cluster.passwords}
    cluster.check_version()
    if fresh:
        cluster.initialize()
        _private_file(marker, _signature(cluster, seed, live))
        _private_file(key, seed)
    return PersonalStorage(cluster, fresh, UUID(bytes=derive("owner")[:16], version=4), derive("sheets"), live)


def _provision(storage: PersonalStorage):
    cluster = storage.cluster
    cluster.provision(databases=("trial",))
    with patch.dict(os.environ, SHICAI_MIGRATION_DSN=cluster.dsn()):
        command.upgrade(Config(str(API / "alembic.ini")), REVISION)
    if not storage.live:
        publish_trial(cluster, persistent=True)
    with cluster.connect("shicai_auth") as conn:
        conn.execute("INSERT INTO shicai.app_user(id, email_key) VALUES (%s, %s)", (storage.owner_id, PROFILE))


def _verify(storage: PersonalStorage):
    with storage.cluster.connect() as conn, conn.transaction():
        conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        if conn.execute("SELECT version_num FROM public.shicai_alembic_version").fetchall() != [(REVISION,)]:
            raise StorageError("个人库结构版本不匹配，请先核实迁移记录。")
        tables = conn.execute("SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname='shicai'").fetchall()
        if {row[0] for row in tables} != TABLES:
            raise StorageError("个人库表结构不完整，已停止启动。")
        if conn.execute("SELECT id, email_key FROM shicai.app_user LIMIT 2").fetchall() != [
                (storage.owner_id, PROFILE)]:
            raise StorageError("个人资料缺失或身份不符，已停止启动。")
        snapshot = read_snapshot(conn)
        if snapshot is None and storage.live:
            return  # First successful network check will publish the initial version.
        if not snapshot or not snapshot.issues:
            raise StorageError("个人库缺少期次数据，已停止启动。")


@contextmanager
def personal_storage(pg_bin: Path, root: Path = ROOT, *, live: bool = False) -> Iterator[PersonalStorage]:
    """Hold one OS lock until our own loopback database has stopped."""
    with ExitStack() as stack:
        try:
            _validate_path(root)
            _validate_path(root / ".sync.lock")
            if live:
                stack.enter_context(live_guard(root))
                if (not (root / "identity.key").is_file() and
                        next(root.parent.glob(root.name + "-before-*"), None) is not None):
                    raise StorageError("发现原库保留目录，请先核对恢复状态，不能新建空库。")
            stack.enter_context(exclusive(root))
            cluster = Cluster(pg_bin, root)
            storage = _open(cluster, live)
            cluster.start_server()
            stack.callback(cluster.stop)
            if storage.fresh:
                _provision(storage)
            _verify(storage)
        except BusyError:
            raise StorageError("个人库正在使用中，请勿重复启动。") from None
        except StorageError:
            raise
        except Exception:
            raise StorageError("无法启动或核实个人库，请检查 PostgreSQL 16 和原数据，切勿重置目录。") from None
        yield storage
