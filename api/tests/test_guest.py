import json
from hashlib import sha256
from unittest.mock import patch

import httpx
import pytest

from app.guest import create_guest_app
from app.publication import exclusive, publish
from app.source import sample_feed


@pytest.fixture
def anyio_backend():
    return "asyncio"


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
        fixture = sample_feed("published")
        with exclusive(tmp_path):
            publish(tmp_path, fixture.read())
        with patch("app.source.datetime") as clock:
            clock.now.return_value = fixture.now()
            state = await http.get("/api/v1/state")
        assert state.status_code == 200
        assert state.json()["source"] == "snapshot"
        (tmp_path / "current.json").write_text("broken", encoding="utf8")
        assert (await http.get("/api/v1/state")).status_code == 503


@pytest.mark.anyio
async def test_public_entry_switch_blocks_old_tabs_until_an_intact_entry_is_restored(monkeypatch, tmp_path):
    store = tmp_path / "store"
    release = tmp_path / "release"
    entry = release / "public" / "index.html"
    entry.parent.mkdir(parents=True)
    primary = b"guest"
    manifest = {"schema": 1, "hashes": {"index.html": sha256(primary).hexdigest()}}
    (release / "release.json").write_text(json.dumps(manifest))
    monkeypatch.setenv("SHICAI_STORE", str(store))
    monkeypatch.setenv("SHICAI_RELEASE", str(release))
    monkeypatch.delenv("SHICAI_SNAPSHOT", raising=False)
    monkeypatch.delenv("SHICAI_SAMPLE_PHASE", raising=False)
    fixture = sample_feed("published")
    with exclusive(store):
        publish(store, fixture.read())
    transport = httpx.ASGITransport(app=create_guest_app())
    with patch("app.source.datetime") as clock:
        clock.now.return_value = fixture.now()
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            for html, status in [(None, 503), (primary, 200), (b"readonly", 503), (b"damaged", 503), (primary, 200)]:
                if html is not None:
                    entry.write_bytes(html)
                res = await client.get("/api/v1/state")
                assert res.status_code == status
                if status == 503:
                    assert res.json()["error"]["code"] == "SNAPSHOT_UNAVAILABLE"
                    assert "latest_draw" not in res.json()
