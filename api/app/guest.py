"""Store-only ASGI factory for the guest website."""

import json
import os
import re
from collections.abc import Callable
from hashlib import sha256
from pathlib import Path

from .service import ApiError
from .source import store_feed


def entry_hashes(directory: Path) -> tuple[str, str | None]:
    """Pin the allowed entry digests once. Schema 1 never enables replay."""
    path = directory / "release.json"
    if path.is_symlink():
        raise ValueError("游客版发布清单不兼容")
    manifest = json.loads(path.read_bytes())
    if not isinstance(manifest, dict) or not isinstance(manifest.get("hashes"), dict):
        raise ValueError("游客版发布清单不兼容")
    schema = manifest.get("schema")
    if type(schema) is not int or schema not in (1, 2):
        raise ValueError("游客版发布清单不兼容")
    hashes = manifest["hashes"]
    required = ["index.html"]
    if schema == 2:
        required += ["replay.html", "readonly.html"]
    digests = [hashes.get(name) for name in required]
    if (not all(isinstance(d, str) and re.fullmatch(r"[0-9a-f]{64}", d) for d in digests)
            or len(set(digests)) != len(digests)):
        raise ValueError("游客版入口摘要无效或重复")
    return hashes["index.html"], hashes["replay.html"] if schema == 2 else None


def follow_release(directory: Path | None) -> Callable[[bool], bool]:
    """Check one atomic entry per read, including requests from old tabs."""
    guest, replay = entry_hashes(directory) if directory else (None, None)

    def check(is_replay: bool) -> bool:
        digest = None
        if directory:
            entry = directory / "public" / "index.html"
            try:
                if not entry.is_symlink():
                    digest = sha256(entry.read_bytes()).hexdigest()
            except OSError:
                pass  # An unreadable entry grants neither live nor replay access.
        enabled = replay is not None and digest == replay
        if is_replay and not enabled:
            raise ApiError(403, "REPLAY_DISABLED", "历史回放暂未开放，请返回首页")
        if directory and (digest is None or digest not in (guest, replay)):
            raise ValueError("游客版入口已切换，暂停数据更新")
        return enabled

    return check


def create_guest_app():
    store = os.environ.get("SHICAI_STORE")
    if not store or not store.strip() or any(
        key in os.environ for key in ("SHICAI_SNAPSHOT", "SHICAI_SAMPLE_PHASE")
    ):
        raise ValueError("游客版只能使用 SHICAI_STORE 发布目录")
    directory = Path(store)
    if not directory.is_dir():
        raise ValueError("游客版发布目录不存在")

    # Validate deployment settings before importing the development entrypoint.
    from .main import create_app

    release = os.environ.get("SHICAI_RELEASE")
    if release is not None and not release.strip():
        raise ValueError("游客版发布路径不能为空")
    return create_app(store_feed(directory), check_entry=follow_release(Path(release) if release else None))


def create_preview_app():
    """Local rehearsal only. Serve the selected entry and its API on one origin."""
    from starlette.staticfiles import StaticFiles

    release = os.environ.get("SHICAI_RELEASE")
    if not release or not release.strip():
        raise ValueError("同源预览需要指定 SHICAI_RELEASE")
    api = create_guest_app()
    public = Path(release) / "public"
    if public.is_symlink() or Path(os.environ["SHICAI_STORE"]).resolve().is_relative_to(public.resolve()):
        raise ValueError("同源预览需要独立的静态目录")
    api.mount("/", StaticFiles(directory=public, html=True))
    return api
