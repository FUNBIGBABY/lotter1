"""Windows entry points for the private, persistent 5199 site."""

import argparse
import json
import os
import re
import secrets
import shutil
import socket
import subprocess
import sys
import time
from dataclasses import dataclass
from http.client import HTTPConnection, HTTPException
from pathlib import Path
from tempfile import NamedTemporaryFile

from app.draw_monitor import DrawMonitor
from app.publication import BusyError, exclusive
from tests.native_postgres import API
from tests.personal_storage import StorageError, _validate_path, personal_storage
from tests.recover_live import recover_interrupted
from tests.serve_live import PUBLIC
from tests.serve_personal import make_site, personal_assistant, running_site

HOST = "127.0.0.1"
ROOT = API / "var" / "live"
TOOLS = API.parent / "test-results/u01-tools/pgserver/pginstall/bin"


def binaries() -> Path:
    configured = os.environ.get("SHICAI_PG_BIN")
    path = Path(configured).resolve() if configured else TOOLS
    if not all((path / (name + ".exe")).is_file() for name in ("pg_ctl", "postgres", "pg_controldata")):
        raise StorageError("未找到 PostgreSQL 16 工具，请按 docs/PERSONAL.md 设置 SHICAI_PG_BIN。")
    return path


def prepare_site():
    web = PUBLIC.parent
    _validate_path(PUBLIC)
    index = PUBLIC / "index.html"
    if index.is_file():
        stamp = index.stat().st_mtime_ns
        sources = [web / name for name in ("index.html", "vite.config.ts", "package.json", "package-lock.json")]
        assets = re.findall(r'(?:src|href)="(/assets/[^"]+)"', index.read_text(encoding="utf-8"))
        if (assets and all((PUBLIC / name.lstrip("/")).is_file() for name in assets) and
                all(p.stat().st_mtime_ns <= stamp for p in sources) and
                all(p.stat().st_mtime_ns <= stamp for p in (web / "src").rglob("*") if p.is_file())):
            return
    npm = shutil.which("npm.cmd")
    if not npm or not (web / "node_modules").is_dir():
        raise StorageError("需要先安装前端依赖，请按 docs/PERSONAL.md 准备 Node.js 和网页。")
    print("正在构建真实开奖个人版…", flush=True)
    if subprocess.run([npm, "run", "build:live"], cwd=web, timeout=240).returncode or not index.is_file():
        raise StorageError("网页构建失败，请检查前端依赖。")


def assistant():
    # Use the existing ledger only. Opening the site never invokes the model.
    from app.deepseek_trial import KEY_FILE

    if KEY_FILE.is_file() or os.environ.get("DEEPSEEK_API_KEY"):
        try:
            return personal_assistant(True, live=True)
        except SystemExit:
            pass
    return personal_assistant(False)


def _publish(path: Path, run: str, phase: str, message: str = ""):
    with NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as f:
        json.dump(dict(run=run, phase=phase, message=message), f, ensure_ascii=False)
    temp = Path(f.name)
    try:
        # A status reader on Windows may briefly prevent renaming the target.
        for retry in range(10):
            try:
                temp.replace(path)
                return
            except PermissionError:
                if retry == 9:
                    raise
                time.sleep(.05)
    finally:
        temp.unlink(missing_ok=True)


@dataclass(frozen=True)
class Desktop:
    root: Path = ROOT
    port: int = 5199

    @property
    def url(self):
        return f"http://{HOST}:{self.port}"

    @property
    def control(self):
        return self.root.parent / ".desktop"

    @property
    def state(self):
        return self.control / "status.json"

    @property
    def worker_lock(self):
        return self.control / "worker"

    def check_paths(self):
        for path in (self.root, self.control, self.worker_lock, self.state,
                     self.control / ".sync.lock", self.worker_lock / ".sync.lock"):
            _validate_path(path)

    def read(self):
        try:
            state = json.loads(self.state.read_text(encoding="utf-8"))
            if isinstance(state, dict) and re.fullmatch(r"[a-f0-9]{32}", str(state.get("run"))):
                return state
        except (OSError, ValueError):
            pass
        return {}

    def active(self):
        try:
            with exclusive(self.worker_lock):
                return False
        except BusyError:
            return True

    def ready(self, run: str) -> bool:
        connection = HTTPConnection(HOST, self.port, timeout=2)
        try:
            connection.request("GET", "/api/v1/draw-update")
            response = connection.getresponse()
            return response.status == 200 and response.getheader("X-Shicai-Instance") == run
        except (OSError, HTTPException):
            return False
        finally:
            connection.close()

    def serve(self, run: str):
        """Stop through a per-run file in private storage, never a browser route or PID."""
        if not re.fullmatch(r"[a-f0-9]{32}", run):
            raise StorageError("无效启动编号。")
        self.check_paths()
        with exclusive(self.worker_lock):
            _publish(self.state, run, "starting")
            signal = self.control / ("stop-" + run)
            try:
                self._run_site(run, signal)
            except StorageError as exc:
                _publish(self.state, run, "error", str(exc))
                return 1
            except Exception:
                _publish(self.state, run, "error", "启动或停止异常，请核实本机端口、数据库和运行环境。")
                return 1
            _publish(self.state, run, "stopped")
            return 0

    def _run_site(self, run, signal):
        pg_bin = binaries()
        with socket.socket() as sock:
            try:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
                sock.bind((HOST, self.port))
            except OSError:
                raise StorageError("本机端口已被占用。若手动启动过拾彩，请先在原窗口输入 exit。") from None
            if not (self.root / "identity.key").is_file():
                raise StorageError("没有找到原个人库，请核对目录或从备份恢复。首次使用见 docs/PERSONAL.md。")
            retained = recover_interrupted(pg_bin, self.root)
            with personal_storage(pg_bin, self.root, live=True) as storage:
                monitor = DrawMonitor(storage.cluster)
                runtime = assistant()
                api = make_site(storage, self.url, runtime, updates=monitor, public=PUBLIC)

                @api.middleware("http")
                async def instance(request, call_next):
                    result = await call_next(request)
                    if request.url.path == "/api/v1/draw-update" and result.status_code == 200:
                        result.headers["X-Shicai-Instance"] = run
                    return result

                with running_site(api, sock) as worker, monitor.scheduled():
                    mode = "DeepSeek · 发送可能计费" if runtime.deepseek_budget else "本机模拟 · 未启用 DeepSeek"
                    if retained:
                        mode += "\n上次退出异常，已验证恢复副本。原库保留于 " + str(retained)
                    _publish(self.state, run, "ready", mode)
                    while not signal.exists():
                        worker.join(.5)
                        if not worker.is_alive():
                            raise StorageError("本机网站意外退出。")
                    _publish(self.state, run, "stopping")
                    signal.unlink(missing_ok=True)

    def launch(self, run):
        return subprocess.Popen(
            [sys.executable, "-m", "tests.desktop", "serve", run], cwd=API,
            creationflags=subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True)

    def start(self):
        state = self.read()
        if self.active():
            if state.get("phase") == "ready" and self.ready(state["run"]):
                return "拾彩已在运行。\n" + state["message"]
            raise StorageError("服务正在启动、退出或暂时无法核实，请稍后再试。")
        binaries()
        prepare_site()
        run = secrets.token_hex(16)
        process = self.launch(run)
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            state = self.read()
            if state.get("run") == run:
                if state["phase"] == "ready" and self.ready(run):
                    return "拾彩已启动。\n" + state["message"]
                if state["phase"] == "error":
                    raise StorageError(state["message"])
            if process.poll() is not None:
                break
            time.sleep(.25)
        raise StorageError("未能确认网站启动，请用状态命令检查。未强制结束任何进程。")

    def check_stopped(self):
        if (self.root / "cluster/postmaster.pid").exists():
            raise StorageError("未发现受管网站，但数据库有运行标记。手动服务请用 exit，异常退出请先重新启动。")
        print("拾彩已停止。")

    def stop(self):
        if not self.active():
            self.check_stopped()
            return
        state = self.read()
        if state.get("phase") != "ready":
            raise StorageError("尚未确认当前实例，请稍后再试。")
        signal = self.control / ("stop-" + state["run"])
        signal.touch(exist_ok=False)
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            if not self.active():
                final = self.read()
                if (final.get("run") == state["run"] and final.get("phase") == "stopped"
                        and not (self.root / "cluster/postmaster.pid").exists()):
                    print("网站和个人数据库已正常停止。")
                    return
                break
            time.sleep(.25)
        raise StorageError("停止状态待核实，请保留原库，稍后查看状态。")

    def maintain(self, restore: bool):
        from tests.personal_backup import create_backup, list_backups, restore_backup

        pg_bin = binaries()
        if restore:
            copies = list_backups(self.root)
            if not copies:
                raise StorageError("没有找到备份，请核对 api/var/backups。")
            for number, path in enumerate(copies, 1):
                print(f"{number:>3}  {path.name}  {path.stat().st_size / 1024**2:.2f} MiB")
            choice = input("输入要恢复的备份序号，回车取消。").strip()
            if not choice:
                return
            if not choice.isdecimal() or not 1 <= int(choice) <= len(copies):
                raise StorageError("无效的备份序号。")
            path = copies[int(choice) - 1]
            print(f"将恢复 {path.name}。请先确认同步完成并关闭拾彩网页。现有个人库将另存，费用账本不变。")
            if input("输入 RESTORE 确认，其他输入取消。").strip() != "RESTORE":
                return
        elif self.active():
            if input("请确认同步完成并关闭网页。输入 Y 停止服务并备份，其他输入取消。").strip().upper() != "Y":
                return
        if self.active():
            self.stop()
        if restore:
            previous = restore_backup(pg_bin, self.root, path)
            print("恢复并校验完成。")
            if previous:
                print("原库保留于", previous)
        else:
            print("备份完成。文件位于", create_backup(pg_bin, self.root))
            print("请保管好文件。恢复需要本机同一 Windows 账户。")
        print("需要继续使用时请双击启动拾彩。")


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("action", choices=("start", "stop", "status", "backup", "restore", "serve"))
    parser.add_argument("run", nargs="?")
    parser.add_argument("--open", action="store_true", help="Open the site in the default browser after startup")
    args = parser.parse_args()
    if os.name != "nt" or bool(args.run) != (args.action == "serve"):
        parser.error("请在 Windows 上使用拾彩启动脚本。")
    site = Desktop()
    try:
        site.check_paths()
        if args.action == "serve":
            return site.serve(args.run)
        with exclusive(site.control):
            if args.action == "start":
                print("正在核实拾彩个人版…", flush=True)
                print(site.start(), site.url + "/", sep="\n")
                if args.open:
                    os.startfile(site.url + "/")
            elif args.action == "stop":
                site.stop()
            elif args.action == "status":
                state = site.read()
                if site.active():
                    if state.get("phase") != "ready" or not site.ready(state["run"]):
                        raise StorageError("服务正在启动、退出或暂时无法核实。")
                    print("拾彩正在运行", site.url + "/", state["message"], sep="\n")
                else:
                    site.check_stopped()
            else:
                site.maintain(args.action == "restore")
    except BusyError:
        print("已有管理操作正在进行，请等待完成。")
        return 1
    except StorageError as exc:
        print(str(exc))
        return 1
    except (KeyboardInterrupt, EOFError, OSError, ValueError, subprocess.SubprocessError):
        print("操作未完成。请核实程序状态和数据目录，不要删除原文件。")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
