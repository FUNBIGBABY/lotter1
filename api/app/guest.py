"""Store-only ASGI factory for the guest website."""

import json
import os
from hashlib import sha256
from pathlib import Path

from .source import Feed, store_feed


def follow_release(feed: Feed, directory: Path) -> Feed:
    """Old tabs must also stop passing the pre-write check during a rollback."""
    manifest = json.loads((directory / "release.json").read_bytes())
    digest = manifest["hashes"]["index.html"]
    if manifest["schema"] != 1 or not isinstance(digest, str) or len(digest) != 64:
        raise ValueError("游客版发布清单不兼容")
    entry = directory / "public" / "index.html"

    def read():
        if sha256(entry.read_bytes()).hexdigest() != digest:
            raise ValueError("游客版入口已切换，暂停数据更新")
        return feed.read()

    return Feed(feed.source, read, feed.now)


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

    feed = store_feed(directory)
    release = os.environ.get("SHICAI_RELEASE")
    if release is not None:
        if not release.strip():
            raise ValueError("游客版发布路径不能为空")
        feed = follow_release(feed, Path(release))
    return create_app(feed)
