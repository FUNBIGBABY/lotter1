import json
from hashlib import sha256
from unittest.mock import patch

import httpx
import pytest

from app.guest import create_guest_app, create_preview_app
from app.publication import exclusive, publish
from app.source import sample_feed


@pytest.fixture
def anyio_backend():
    return "asyncio"


async def assert_replay_closed(client):
    path = "/api/v1/replay/2026142"
    for response in (await client.get(path + "/history"), await client.post(path + "/reveal?generation=2")):
        assert response.status_code == 403
        assert response.headers["cache-control"] == "no-store"
        body = response.json()
        assert set(body) == {"request_id", "error"}
        assert response.headers["x-request-id"] == body["request_id"]
        assert body["error"]["code"] == "REPLAY_DISABLED"
        assert body["error"]["retryable"] is False


@pytest.mark.parametrize("setting", ["missing", "blank", "absent", "SHICAI_SNAPSHOT", "SHICAI_SAMPLE_PHASE"])
def test_guest_rejects_ambiguous_or_missing_store(monkeypatch, tmp_path, setting):
    for key in ("SHICAI_STORE", "SHICAI_SNAPSHOT", "SHICAI_SAMPLE_PHASE"):
        monkeypatch.delenv(key, raising=False)
    if setting != "missing":
        store = tmp_path / "empty" if setting == "absent" else tmp_path
        monkeypatch.setenv("SHICAI_STORE", " " if setting == "blank" else str(store))
    if setting.startswith("SHICAI_"):
        monkeypatch.setenv(setting, "published")
    with pytest.raises(ValueError, match="游客版"):
        create_guest_app()


@pytest.mark.anyio
async def test_guest_does_not_fall_back_when_store_is_empty_or_damaged(monkeypatch, tmp_path):
    monkeypatch.setenv("SHICAI_STORE", str(tmp_path))
    monkeypatch.delenv("SHICAI_RELEASE", raising=False)
    monkeypatch.delenv("SHICAI_SNAPSHOT", raising=False)
    monkeypatch.delenv("SHICAI_SAMPLE_PHASE", raising=False)
    app = create_guest_app()
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as http:
        assert (await http.get("/api/v1/state")).status_code == 503
        await assert_replay_closed(http)
        fixture = sample_feed("published")
        with exclusive(tmp_path):
            publish(tmp_path, fixture.read())
        with patch("app.source.datetime") as clock:
            clock.now.return_value = fixture.now()
            state = await http.get("/api/v1/state")
        assert state.status_code == 200
        assert state.json()["source"] == "snapshot"
        assert state.json()["replay_enabled"] is False
        await assert_replay_closed(http)
        (tmp_path / "current.json").write_text("broken", encoding="utf8")
        assert (await http.get("/api/v1/state")).status_code == 503


@pytest.fixture
def release_site(monkeypatch, tmp_path):
    store = tmp_path / "store"
    release = tmp_path / "release"
    entry = release / "public" / "index.html"
    entry.parent.mkdir(parents=True)
    monkeypatch.setenv("SHICAI_STORE", str(store))
    monkeypatch.setenv("SHICAI_RELEASE", str(release))
    monkeypatch.delenv("SHICAI_SNAPSHOT", raising=False)
    monkeypatch.delenv("SHICAI_SAMPLE_PHASE", raising=False)
    store.mkdir()
    return store, release / "release.json", entry


def release_manifest():
    hashes = {page + ".html": sha256(page.encode()).hexdigest() for page in ("index", "replay", "readonly")}
    return {"schema": 2, "hashes": hashes}


@pytest.mark.anyio
async def test_release_preview_follows_entry_without_exposing_the_release_directory(release_site):
    _, manifest_path, entry = release_site
    manifest_path.write_text(json.dumps(release_manifest()))
    (manifest_path.parent / "replay.html").write_bytes(b"replay")
    entry.write_bytes(b"index")
    transport = httpx.ASGITransport(app=create_preview_app())
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        for name in ["/replay.html", "/release.json"]:
            assert (await client.get(name)).status_code == 404
        await assert_replay_closed(client)
        for page in [b"index", b"replay", b"readonly", b"index"]:
            entry.write_bytes(page)
            response = await client.get("/?replay=2026142")
            assert response.content == page
            assert response.headers["cache-control"] == "no-store"


def test_preview_never_serves_store_as_static_files(monkeypatch, release_site):
    _, manifest_path, entry = release_site
    manifest_path.write_text(json.dumps(release_manifest()))
    monkeypatch.setenv("SHICAI_STORE", str(entry.parent))
    with pytest.raises(ValueError, match="独立的静态目录"):
        create_preview_app()
    monkeypatch.delenv("SHICAI_RELEASE")
    with pytest.raises(ValueError, match="SHICAI_RELEASE"):
        create_preview_app()


@pytest.mark.parametrize("problem", [
    "missing", "duplicate", "readonly", "invalid", "not_text", "unknown_schema", "float_schema", "no_hashes",
])
def test_guest_rejects_ambiguous_release_entry(release_site, problem):
    _, manifest_path, _ = release_site
    manifest = release_manifest()
    hashes = manifest["hashes"]
    if problem == "missing":
        del hashes["replay.html"]
    elif problem == "duplicate":
        hashes["replay.html"] = hashes["index.html"]
    elif problem == "readonly":
        hashes["readonly.html"] = hashes["replay.html"]
    elif problem == "invalid":
        hashes["index.html"] = "x" * 64
    elif problem == "not_text":
        hashes["replay.html"] = []
    elif problem == "unknown_schema":
        manifest["schema"] = 3
    elif problem == "float_schema":
        manifest["schema"] = 2.0
    elif problem == "no_hashes":
        del manifest["hashes"]
    manifest_path.write_text(json.dumps(manifest))
    with pytest.raises(ValueError, match="游客版"):
        create_guest_app()


@pytest.mark.anyio
@pytest.mark.parametrize("schema", [1, 2])
async def test_public_entry_switch_blocks_old_tabs_until_an_intact_entry_is_restored(release_site, schema):
    store, manifest_path, entry = release_site
    manifest = release_manifest()
    if schema == 1:
        manifest["schema"] = 1
        del manifest["hashes"]["replay.html"]
    manifest_path.write_text(json.dumps(manifest))
    fixture = sample_feed("published")
    with exclusive(store):
        publish(store, fixture.read())
    transport = httpx.ASGITransport(app=create_guest_app())
    with patch("app.source.datetime") as clock:
        clock.now.return_value = fixture.now()
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            for html in [None, b"index", b"replay", b"index", b"replay", b"readonly", b"damaged", b"index"]:
                if html is not None:
                    entry.write_bytes(html)
                replay = schema == 2 and html == b"replay"
                status = 200 if html == b"index" or replay else 503
                state = await client.get("/api/v1/state")
                draws = await client.get("/api/v1/draws?from=2026141&to=2026142&generation=2")
                assert state.status_code == draws.status_code == status
                if status == 200:
                    assert state.json()["replay_enabled"] is replay
                if status == 503:
                    assert state.json()["error"]["code"] == "SNAPSHOT_UNAVAILABLE"
                    assert "latest_draw" not in state.json()
                if not replay:
                    await assert_replay_closed(client)
                    continue
                path = "/api/v1/replay/2026142"
                history = await client.get(path + "/history")
                assert history.status_code == 200
                assert history.json()["draws"][-1]["code"] == "2026141"
                answer = await client.post(path + "/reveal?generation=2")
                assert answer.status_code == 200
                assert answer.json()["draw"] == state.json()["latest_draw"]
