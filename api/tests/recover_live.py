"""Recover a stopped but unclean Windows cluster on a separate copy."""

import ctypes
import os
import shutil
import socket
import subprocess
from ctypes import wintypes
from pathlib import Path

from app.publication import BusyError, exclusive
from tests.native_postgres import Cluster
from tests.personal_storage import StorageError, _validate_path, live_guard, personal_storage


def _absent(pid: int) -> bool:
    # os.kill(pid, 0) can terminate the process on Windows. Query only.
    if os.name != "nt":
        return False
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
    handle = kernel.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if handle:
        kernel.CloseHandle(handle)
        return False
    return ctypes.get_last_error() == 87  # ERROR_INVALID_PARAMETER, never ACCESS_DENIED


def _stopped(cluster: Cluster) -> bytes:
    """Require agreement of the pid file, process table, pg_ctl and old port."""
    marker = cluster.data / "postmaster.pid"
    _validate_path(marker)
    if not marker.is_file() or marker.stat().st_size > 4096:
        raise StorageError("个人库运行标记异常，请保留原目录。")
    raw = marker.read_bytes()
    lines = raw.decode("utf-8").splitlines()
    if (len(lines) != 8 or not lines[0].isdecimal() or not lines[2].isdecimal()
            or not lines[3].isdecimal() or lines[5] != "127.0.0.1"
            or Path(lines[1]) != cluster.data or lines[-1].strip() != "ready"):
        raise StorageError("无法确认原库所在位置或状态，请保留运行标记。")
    pid, port = int(lines[0]), int(lines[3])
    if not 0 < pid < 2**32 or not 0 < port < 65536 or not _absent(pid):
        raise StorageError("原数据库进程可能仍在运行，请核对后再试。")
    status = subprocess.run([cluster.bin / "pg_ctl.exe", "status", "-D", cluster.data],
                            env={k: v for k, v in os.environ.items() if not k.upper().startswith("PG")},
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            timeout=10)
    if status.returncode != 3:
        raise StorageError("无法确认数据库已停止，已保留原目录。")
    with socket.socket() as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        sock.bind(("127.0.0.1", port))
    return raw


def recover_interrupted(pg_bin: Path, root: Path) -> Path | None:
    """Never remove the source PID or run recovery in the original directory."""
    if not (root / "cluster" / "postmaster.pid").exists():
        return None
    from tests.personal_backup import install_workspace, staging_area, workspace_paths

    try:
        with live_guard(root), staging_area(root) as stage:
            _validate_path(root / ".sync.lock")
            with exclusive(root):
                cluster = Cluster(pg_bin, root)
                cluster.check_version()
                before = _stopped(cluster)
                for path in workspace_paths(root):
                    destination = stage / path.relative_to(root)
                    if path == cluster.data / "postmaster.pid":
                        continue
                    if path.is_dir():
                        destination.mkdir(exist_ok=True, parents=True)
                    else:
                        destination.parent.mkdir(exist_ok=True, parents=True)
                        shutil.copyfile(path, destination)
                if not (stage / "identity.key").is_file():
                    raise StorageError("缺少个人库身份，无法恢复。")
                with personal_storage(pg_bin, stage, live=True) as verified:
                    if verified.fresh:
                        raise StorageError("恢复副本无效。")
                if before != _stopped(cluster):
                    raise StorageError("检查期间数据库状态变化，请重新确认。")
            return install_workspace(root, stage)
    except StorageError:
        raise
    except (OSError, ValueError, BusyError, RuntimeError, subprocess.SubprocessError):
        raise StorageError("未能确认上次退出状态或恢复副本，请保留原目录和运行标记。") from None
