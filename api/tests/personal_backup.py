"""Offline physical backups of the 5199 workspace, outside the web root."""

import hmac
import os
import re
import secrets
import shutil
import stat
import subprocess
import tempfile
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

from app.publication import BusyError, exclusive
from tests.backup_protection import protect
from tests.native_postgres import Cluster
from tests.personal_storage import REVISION, StorageError, _open, _validate_path, live_guard, personal_storage

PACKED = 48 * 1024 * 1024
EXPANDED = 512 * 1024 * 1024
ENTRIES = 25000
NAME = re.compile(r"shicai-[0-9]{8}-[0-9]{6}-[0-9a-f]{12}\.scbak")
INVALID = "备份不完整、格式有误或与本机版本不匹配。"
LIMIT = "个人库超出本机备份上限，请保留完整目录。"


def _stamp() -> str:
    return datetime.now().strftime("%Y%m%d-%H%M%S-") + secrets.token_hex(6)


@contextmanager
def _errors():
    try:
        yield
    except StorageError:
        raise
    except BusyError:
        raise StorageError("个人库正在使用中，请正常停止后重试。") from None
    except Exception:
        raise StorageError("备份或恢复未完成，请检查文件、权限、磁盘空间和 PostgreSQL 版本。") from None


def _info(path: Path) -> os.stat_result:
    info = path.lstat()
    regular = stat.S_ISREG(info.st_mode) and info.st_nlink == 1
    if (not (regular or stat.S_ISDIR(info.st_mode))
            or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
        raise StorageError("备份与恢复不允许链接、重解析点或特殊文件。")
    return info


def _name(name: str):
    parts = name.split("/")
    if name != "identity.key" and parts[0] != "cluster":
        raise StorageError(INVALID)
    for part in parts:
        if (not re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", part) or part.endswith(".")
                or re.fullmatch(r"(?:con|prn|aux|nul|com[0-9]|lpt[0-9])", part.split(".")[0], re.I)):
            raise StorageError(INVALID)
    if len(parts) > 12:
        raise StorageError(INVALID)


def workspace_paths(root: Path) -> Iterator[Path]:
    """Only the workspace identity and the complete cluster, including empty directories."""
    _validate_path(root)
    _info(root)
    key, data = root / "identity.key", root / "cluster"
    if not stat.S_ISREG(_info(key).st_mode) or not stat.S_ISDIR(_info(data).st_mode):
        raise StorageError("个人库身份或数据目录不完整。")
    yield key
    yield data

    def children(folder):
        for path in folder.iterdir():
            _name(path.relative_to(root).as_posix())
            info = _info(path)
            yield path
            if stat.S_ISDIR(info.st_mode):
                yield from children(path)

    yield from children(data)


def _stopped(cluster: Cluster):
    if os.path.lexists(cluster.data / "postmaster.pid"):
        raise StorageError("个人库尚有运行标记，请先正常停止或核实异常退出。")
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("PG")}
    env.update(LC_ALL="C", LANG="C", LANGUAGE="C")
    output = subprocess.run([cluster.bin / "pg_controldata.exe", cluster.data], env=env,
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            check=True, timeout=15).stdout
    if not re.search(rb"^Database cluster state:\s+shut down\s*$", output, flags=re.M):
        raise StorageError("个人库未正常关闭，请检查原服务后再试。")


def _existing(pg_bin: Path, root: Path):
    # Do not call _open on an empty folder: that path is reserved for initialization.
    if not (root / "identity.key").is_file() or not (root / "cluster" / "shicai.id").is_file():
        raise StorageError("个人库不完整，请核实原目录。")
    cluster = Cluster(pg_bin, root)
    storage = _open(cluster, live=True)
    _stopped(cluster)
    return storage.owner_id


def _version(pg_bin: Path) -> bytes:
    version = Cluster(pg_bin, pg_bin).run("postgres", "--version")
    return f"shicai-live:1:{REVISION}:{version}".encode()


class _BoundedBuffer(BytesIO):
    def write(self, data):
        if self.tell() + len(data) > PACKED:
            raise StorageError(LIMIT)
        return super().write(data)


def _pack(pg_bin: Path, root: Path) -> bytes:
    buffer = _BoundedBuffer()
    total = 0
    with ZipFile(buffer, "w", compression=ZIP_DEFLATED, compresslevel=3) as archive:
        archive.comment = _version(pg_bin)
        for i, path in enumerate(workspace_paths(root), 1):
            if path.is_file():
                total += path.stat().st_size
            if i > ENTRIES or total > EXPANDED:
                raise StorageError(LIMIT)
            archive.write(path, path.relative_to(root).as_posix())
    data = buffer.getvalue()
    return protect(sha256(data).digest() + data)


def _read(path: Path) -> bytes:
    maximum = PACKED + 65536  # DPAPI framing and digest.
    info = _info(path)
    if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= maximum:
        raise StorageError(INVALID)
    with path.open("rb") as file:
        raw = file.read(maximum + 1)
    if len(raw) != info.st_size:
        raise StorageError(INVALID)
    plain = protect(raw, decrypt=True)
    digest, data = plain[:32], plain[32:]
    if len(data) > PACKED or not hmac.compare_digest(digest, sha256(data).digest()):
        raise StorageError(INVALID)
    return data


def _unpack(data: bytes, stage: Path, version: bytes):
    seen: set[str] = set()
    total = 0
    with ZipFile(BytesIO(data)) as archive:
        if archive.comment != version or len(archive.filelist) > ENTRIES:
            raise StorageError(INVALID)
        for member in archive.infolist():
            name = member.filename.removesuffix("/")
            _name(name)
            total += member.file_size
            if total > EXPANDED:
                raise StorageError(LIMIT)
            kind = stat.S_IFDIR if member.is_dir() else stat.S_IFREG
            parent = name.rpartition("/")[0].lower()
            if (member.orig_filename != member.filename or name.lower() in seen
                    or (parent and parent not in seen)
                    or member.compress_type not in (ZIP_STORED, ZIP_DEFLATED)
                    or stat.S_IFMT(member.external_attr >> 16) != kind
                    or member.external_attr & stat.FILE_ATTRIBUTE_REPARSE_POINT
                    or (member.is_dir() and member.file_size) or name.lower() == "cluster/postmaster.pid"):
                raise StorageError(INVALID)
            seen.add(name.lower())
            # Every parent directory must appear explicitly, before its children.
            target = stage / name
            if member.is_dir():
                target.mkdir(mode=0o700)
            else:
                with archive.open(member) as src, target.open("xb") as dest:
                    shutil.copyfileobj(src, dest, 128 * 1024)
                    if dest.tell() != member.file_size:
                        raise StorageError(INVALID)
        if not {"identity.key", "cluster/shicai.id", "cluster/global/pg_control"} <= seen:
            raise StorageError(INVALID)


def _folder(root: Path) -> Path:
    folder = root.parent / "backups"
    _validate_path(folder)
    if folder.exists() and not stat.S_ISDIR(_info(folder).st_mode):
        raise StorageError("备份目录异常。")
    return folder


def list_backups(root: Path) -> list[Path]:
    with _errors():
        folder = _folder(root)
        if not folder.exists():
            return []
        paths = [p for p in folder.iterdir() if NAME.fullmatch(p.name) and stat.S_ISREG(_info(p).st_mode)]
        return sorted(paths, key=lambda p: p.stat().st_mtime_ns, reverse=True)


def create_backup(pg_bin: Path, root: Path) -> Path:
    with _errors(), live_guard(root):
        if not root.is_dir():
            raise StorageError("尚无可备份的真实个人库。")
        _validate_path(root / ".sync.lock")
        with exclusive(root):
            _existing(pg_bin, root)
            payload = _pack(pg_bin, root)
        folder = _folder(root)
        folder.mkdir(mode=0o700, exist_ok=True)
        final = folder / ("shicai-" + _stamp() + ".scbak")
        with tempfile.NamedTemporaryFile(dir=folder, delete=False) as handle:
            temp = Path(handle.name)
            try:
                handle.write(payload)
                handle.flush()
                os.fsync(handle.fileno())
            except BaseException:
                handle.close()
                temp.unlink(missing_ok=True)
                raise
        try:
            del payload
            with ZipFile(BytesIO(_read(temp))) as check:
                if check.testzip() is not None:
                    raise StorageError(INVALID)
            temp.rename(final)
        finally:
            temp.unlink(missing_ok=True)
        return final


def install_workspace(root: Path, staged: Path) -> Path | None:
    """With the outer live_guard held and both clusters stopped, retain the entire original."""
    _validate_path(root)
    _validate_path(staged)
    if (not staged.is_dir() or root == staged or root in staged.parents or staged in root.parents
            or os.path.lexists(staged / "cluster" / "postmaster.pid")):
        raise StorageError("恢复副本未就绪。")
    old = None
    if root.exists():
        old = root.with_name(root.name + "-before-" + _stamp())
        root.rename(old)
    try:
        staged.rename(root)
    except BaseException:
        if old:
            try:
                old.rename(root)
            except OSError:
                raise StorageError(f"无法自动回退。请先保留并核实原目录 {old.name}，不要新建个人库。") from None
        raise
    return old


@contextmanager
def staging_area(root: Path) -> Iterator[Path]:
    work = Path(tempfile.mkdtemp(prefix=".restore-", dir=root.parent))
    stage = work / "data"
    try:
        stage.mkdir(mode=0o700)
        yield stage
    finally:
        # A failed stop must not remove files beneath a running PostgreSQL.
        if not os.path.lexists(stage / "cluster" / "postmaster.pid"):
            shutil.rmtree(work, ignore_errors=True)


def restore_backup(pg_bin: Path, root: Path, backup: Path) -> Path | None:
    with _errors(), live_guard(root):
        if backup.parent != _folder(root) or not NAME.fullmatch(backup.name):
            raise StorageError("请从本机备份列表中选择文件。")
        owner = None
        if root.exists():
            _validate_path(root / ".sync.lock")
            with exclusive(root):
                owner = _existing(pg_bin, root)
        with staging_area(root) as stage:
            _unpack(_read(backup), stage, _version(pg_bin))
            identity = _existing(pg_bin, stage)
            if owner is not None and identity != owner:
                raise StorageError("备份来自另一份个人资料，已停止恢复。")
            with personal_storage(pg_bin, stage, live=True) as restored:
                # Only mutate the validated copy. Old browser sessions must not
                # be able to replay queued edits against an earlier version.
                with restored.cluster.connect("shicai_auth") as conn:
                    conn.execute("DELETE FROM shicai.auth_session")
            _stopped(restored.cluster)
            if owner is not None:
                with exclusive(root):
                    if owner != _existing(pg_bin, root):
                        raise StorageError("原个人资料已变化。")
            elif root.exists():
                raise StorageError("恢复期间出现新的个人库。")
            return install_workspace(root, stage)
