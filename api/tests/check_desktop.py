"""Windows desktop smoke test. A disposable cluster, local simulator and synthetic draws."""

import argparse
import os
import socket
import subprocess
import sys
import time
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import httpx

from tests import desktop
from tests.native_postgres import API
from tests.personal_storage import personal_storage
from tests.serve_live import synthetic_pages


class OfflineDesktop(desktop.Desktop):
    def launch(self, run):
        return subprocess.Popen(
            [sys.executable, "-m", "tests.check_desktop", "--child", str(self.root.parent),
             "--port", str(self.port), "--run", run],
            cwd=API, creationflags=subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True)


def worker(folder: Path, port: int, run: str):
    if (folder.resolve() != folder or folder.parent != API / "var" or not folder.name.startswith("desktop-check-")
            or not (folder / "fixture").is_file() or not 1024 < port < 65536):
        raise SystemExit("Expected an isolated test directory")
    monitor = desktop.DrawMonitor
    with (patch.object(desktop, "DrawMonitor", lambda c: monitor(c, download=synthetic_pages)),
          patch.object(desktop, "assistant", lambda: desktop.personal_assistant(False))):
        return desktop.Desktop(folder / "live", port).serve(run)


def check(folder: Path):
    (folder / "fixture").touch()
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        site = OfflineDesktop(folder / "live", sock.getsockname()[1])
    tools = desktop.binaries()
    marker = site.root / "cluster/postmaster.pid"
    with personal_storage(tools, site.root, live=True) as original:
        stopped = marker.read_bytes()
    assert not marker.exists()
    # Simulate a leftover PID without killing a process. The recovery path
    # must preserve this original tree, including the old mark, byte for byte.
    marker.write_bytes(stopped)
    site.check_paths()
    with desktop.exclusive(site.control):
        try:
            with patch.object(desktop, "prepare_site"):
                first = site.start()
                assert "已验证恢复副本" in first and "本机模拟" in first
                old, = folder.glob("live-before-*")
                assert (old / "cluster/postmaster.pid").read_bytes() == stopped
                state = site.read()
                assert "已在运行" in site.start()
                assert site.read() == state and site.active()
                with httpx.Client(base_url=site.url, trust_env=False) as http:
                    assert http.get("/").status_code == 200
                    for _ in range(60):
                        if http.get("/api/v1/draw-update").json()["verified_count"] == 100:
                            break
                        time.sleep(.25)
                    else:
                        raise AssertionError("Synthetic draws unavailable")
                with patch("builtins.input", return_value=""):
                    site.maintain(False)
                assert site.active() and not list(folder.glob("backups/*.scbak"))
                with patch("builtins.input", return_value="Y"):
                    site.maintain(False)
                assert not marker.exists() and not site.active()
                backup, = (folder / "backups").glob("*.scbak")
                with patch("builtins.input", side_effect=["1", "cancel"]):
                    site.maintain(True)
                assert backup.is_file() and list(folder.glob("live-before-*")) == [old]
                assert "已启动" in site.start()
                assert site.read()["run"] != state["run"]
                with patch("builtins.input", side_effect=["1", "RESTORE"]):
                    site.maintain(True)
                assert not marker.exists() and not site.active()
                assert old.is_dir() and len(list(folder.glob("live-before-*"))) == 2
                assert "已启动" in site.start()
                site.stop()
                site.check_stopped()
                assert not site.active()
        finally:
            if site.active() and site.read().get("phase") == "ready":
                site.stop()
        with personal_storage(tools, site.root, live=True) as reopened:
            assert reopened.owner_id == original.owner_id and not reopened.fresh
        assert not marker.exists()
    print("Offline startup, duplicate open, stop, recovery copy, backup, cancellation and restore passed.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--child", type=Path)
    parser.add_argument("--port", type=int)
    parser.add_argument("--run")
    args = parser.parse_args()
    if os.name != "nt" or not __debug__ or not (desktop.PUBLIC / "index.html").is_file():
        raise SystemExit("Use Windows with assertions and the live frontend build")
    if args.child:
        return worker(args.child, args.port, args.run)
    work = API / "var"
    work.mkdir(exist_ok=True)
    with TemporaryDirectory(dir=work, prefix="desktop-check-") as folder:
        check(Path(folder))


if __name__ == "__main__":
    raise SystemExit(main())
