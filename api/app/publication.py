"""Publish immutable local snapshots by changing one small manifest."""

import errno
import os
from contextlib import contextmanager
from hashlib import sha256
from pathlib import Path
from tempfile import mkstemp
from typing import Iterator, Literal
from uuid import UUID

from pydantic import AwareDatetime, Field, TypeAdapter

from .models import Model, Revision, Snapshot

if os.name == "nt":
    import msvcrt
else:
    import fcntl


class BusyError(Exception):
    """Another process owns the publication directory."""


@contextmanager
def exclusive(directory: Path) -> Iterator[None]:
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    # Keep this inode between runs. Closing the handle releases the OS lock,
    # including when a worker exits unexpectedly.
    with (directory / ".sync.lock").open("a+b") as lock:
        try:
            if os.name == "nt":
                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            if exc.errno in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                raise BusyError("已有同步任务正在运行") from exc
            raise
        yield


class Manifest(Model):
    schema_version: Literal[1]
    generation: Revision
    published_at: AwareDatetime
    digest: str = Field(pattern=r"^[0-9a-f]{64}$")

    @property
    def filename(self) -> str:
        # Leave room for long Windows directories. Reads verify all 256 bits.
        return f"snapshot-{self.generation}-{self.digest[:32]}.json"


class DatabaseManifest(Model):
    # Old file-only workers reject this shape, including attempts to publish.
    schema_version: Literal[2]
    stream_id: UUID
    writer_id: UUID
    baseline: Manifest


_pointer = TypeAdapter(Manifest | DatabaseManifest)


def _read(path: Path, manifest: Manifest) -> Snapshot:
    if path.is_symlink():
        raise ValueError("快照不能使用符号链接")
    data = path.read_bytes()
    if sha256(data).hexdigest() != manifest.digest:
        raise ValueError("快照摘要不符")
    snapshot = Snapshot.model_validate_json(data)
    if snapshot.generation != manifest.generation or snapshot.published_at != manifest.published_at:
        raise ValueError("快照与清单不符")
    return snapshot


def read_pointer(directory: Path) -> Manifest | DatabaseManifest | None:
    path = directory / "current.json"
    if path.is_symlink():
        raise ValueError("清单不能使用符号链接")
    try:
        data = path.read_bytes()
    except FileNotFoundError:
        if next(directory.glob("snapshot-*.json"), None) is not None:
            raise ValueError("已有快照，缺少发布清单，请先核实")
        return None
    return _pointer.validate_json(data)


def read_file(directory: Path, manifest: Manifest) -> Snapshot:
    return _read(directory / manifest.filename, manifest)


def read_current(directory: Path) -> Snapshot | None:
    manifest = read_pointer(directory)
    if isinstance(manifest, DatabaseManifest):
        raise ValueError("本目录已由数据库接管")
    return read_file(directory, manifest) if manifest else None


@contextmanager
def _staged(directory: Path, data: bytes) -> Iterator[Path]:
    fd, name = mkstemp(dir=directory, suffix=".tmp")
    path = Path(name)
    try:
        with os.fdopen(fd, "wb") as output:
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
        yield path
    finally:
        path.unlink(missing_ok=True)


def _sync_directory(directory: Path) -> None:
    if os.name != "nt":
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def publish(directory: Path, snapshot: Snapshot) -> None:
    """Caller holds exclusive() throughout the entire read/merge/publish cycle."""
    current = read_current(directory)
    if current and snapshot.generation != current.generation + 1:
        raise ValueError("发布版本必须紧跟当前版本")
    data = snapshot.model_dump_json().encode()
    manifest = Manifest(schema_version=1, generation=snapshot.generation,
                        published_at=snapshot.published_at, digest=sha256(data).hexdigest())
    target = directory / manifest.filename
    with _staged(directory, data) as staged:
        _read(staged, manifest)
        try:
            # Windows rename refuses an existing target. POSIX rename can
            # overwrite it, so use an exclusive hard link on that platform.
            if os.name == "nt":
                staged.rename(target)
            else:
                os.link(staged, target)
        except FileExistsError:
            _read(target, manifest)  # Same candidate left before a pointer switch.
    _sync_directory(directory)
    replace_pointer(directory, manifest)


def replace_pointer(directory: Path, manifest: Manifest | DatabaseManifest) -> None:
    """Caller holds exclusive(). Both readers and writers follow this one pointer."""
    pointer = manifest.model_dump_json().encode()
    with _staged(directory, pointer) as staged:
        if staged.read_bytes() != pointer:
            raise ValueError("清单回读不符")
        os.replace(staged, directory / "current.json")
    _sync_directory(directory)
