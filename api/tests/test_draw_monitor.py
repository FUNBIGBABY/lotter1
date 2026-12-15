"""The live service exposes cached results only and never downloads on a page read."""

from datetime import datetime, timedelta
from threading import Event
from unittest.mock import MagicMock, Mock, patch
from uuid import uuid4

import httpx
import pytest

from app.assistant_trial import options, trial_runtime
from app.draw_monitor import DrawMonitor
from app.ingest import Approval
from app.models import BEIJING
from app.personal import personal_app
from app.source import sample_feed
from tests.serve_live import settings
from tests.test_live_draws import pages

ORIGIN = "http://127.0.0.1:5199"
NOW = datetime(2026, 12, 15, 18, tzinfo=BEIJING)


def monitor(download):
    cluster = MagicMock()
    conn = cluster.connect.return_value.__enter__.return_value
    conn.execute.return_value.fetchone.return_value = (NOW,)
    with patch("app.draw_monitor.read_snapshot", return_value=None):
        return DrawMonitor(cluster, download, clock=lambda: NOW)


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.mark.parametrize("flags", [
    ["--host", "0.0.0.0"], ["--port", "0"], ["--port", "80"], ["--port", "65536"],
    ["--deepseek", "--check", "chrome"], ["--deep"], ["--sample"], ["--url", "http://localhost/"],
])
def test_no_public_host_custom_feed_or_paid_checks(flags):
    with pytest.raises(SystemExit):
        settings(["--pg-bin", ".", *flags])


def test_single_worker_keeps_previous_snapshot_available_and_does_not_leak_exceptions():
    started, finish = Event(), Event()

    def slow_download():
        started.set()
        assert finish.wait(5)
        return pages("2026143")

    updates = monitor(slow_download)
    with patch("app.draw_monitor.read_snapshot", return_value=None), patch("app.draw_monitor.write_snapshot") as write:
        with updates.scheduled():
            try:
                assert started.wait(3)
                assert updates.status().status == "updating"
                assert not updates.check()
                with pytest.raises(ValueError):
                    updates.feed.read()
            finally:
                finish.set()
        write.assert_called_once()
    assert updates.status().status == "ok"
    assert updates.status().checked_at == updates.status().last_success_at == NOW
    before = updates.feed.read()
    updates.download = Mock(side_effect=RuntimeError("private database DSN"))
    assert not updates.check(Approval("2026143", 1, "does not need approval"))
    updates.download.assert_not_called()
    updates.clock = lambda: NOW + timedelta(minutes=2)
    assert not updates.check()
    status = updates.status()
    assert status.status == "offline" and status.last_success_at == NOW
    assert status.generation == before.generation and status.next_check_at == NOW + timedelta(minutes=32)
    assert "private" not in status.model_dump_json()
    status.issues.clear()
    assert updates.status().issues and updates.feed.read() == before


@pytest.mark.anyio
async def test_empty_archive_never_falls_back_or_downloads_from_http(tmp_path):
    download = Mock(side_effect=OSError("no connection"))
    updates = monitor(download)
    assert not updates.check()
    args = dict(origin=ORIGIN, public=tmp_path, auth_store=Mock(), owner_id=uuid4(), csrf_secret=b"s" * 32,
                sheets=Mock(), assistant=trial_runtime(options(["--enable"]), enabled=True))
    with pytest.raises(ValueError):
        personal_app(**args, feed=sample_feed(), updates=updates)
    with pytest.raises(ValueError):
        personal_app(**args, feed=updates.feed)
    app = personal_app(**args, feed=updates.feed, updates=updates)
    async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url=ORIGIN) as http:
        for _ in range(2):
            status = await http.get("/api/v1/draw-update")
            assert status.status_code == 200 and status.headers["cache-control"] == "no-store"
            assert status.json()["status"] == "offline" and status.json()["generation"] == 0
            assert (await http.get("/api/v1/state")).status_code == 503
        assert (await http.get("/api/v1/draw-update?refresh=1")).status_code == 422
        assert (await http.post("/api/v1/draw-update", headers={"Origin": ORIGIN})).status_code == 405
        for path in ("/api/v1/me/imports", "/api/v1/me/imports/"):
            assert (await http.post(path, headers={"Origin": ORIGIN}, json={})).status_code == 403
    download.assert_called_once()
    args["auth_store"].personal_login.assert_not_called()
