"""Personal launcher is explicit, local and separate from the legacy trials."""

from unittest.mock import Mock
from uuid import uuid4

import httpx
import pytest

from app.assistant_trial import options, trial_runtime
from app.personal import personal_app
from app.source import sample_feed
from tests.serve_personal import settings

ORIGIN = "http://127.0.0.1:5197"


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.mark.parametrize("invalid", [
    ["--port", "0"], ["--port", "65536"], ["--port", "80"], ["--host", "0.0.0.0"],
    ["--deepseek", "--check", "chrome"], ["--provider-fixture"], ["--deepseek", "--provider-fixture"],
    ["--account-limit", "500"], ["--guest-limit", "500"], ["--deep"],
])
def test_personal_flags_fail_closed(invalid):
    with pytest.raises(SystemExit):
        settings(["--pg-bin", ".", *invalid])


def test_offline_by_default_and_no_url_or_environment_switch(monkeypatch):
    monkeypatch.setenv("SHICAI_PERSONAL_CHECK", ORIGIN)
    monkeypatch.setenv("SHICAI_DEEPSEEK", "1")
    args = settings(["--pg-bin", "."])
    assert args.port == 5198 and not args.deepseek and not args.provider_fixture and not args.check


@pytest.mark.anyio
async def test_only_same_origin_loopback_site_can_enter_the_single_workspace(tmp_path):
    (tmp_path / "index.html").write_text("local", encoding="utf8")
    store = Mock()
    app = personal_app(origin=ORIGIN, public=tmp_path, feed=sample_feed("before"), auth_store=store,
                       owner_id=uuid4(), csrf_secret=b"s" * 32,
                       sheets=Mock(), assistant=trial_runtime(options(["--enable"]), enabled=True))
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=ORIGIN,
    ) as http:
        page = await http.get("/", headers={"Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document",
                                            "Sec-Fetch-Site": "cross-site"})
        assert page.status_code == 200 and page.text == "local"
        assert "frame-ancestors 'none'" in page.headers["content-security-policy"]
        assert page.headers["cache-control"] == "no-store"
        assert not page.cookies
        for headers in ({"Host": "localhost:5197"}, {"Origin": "null"}, {"Origin": "http://127.0.0.1:5196"},
                        {"Sec-Fetch-Site": "cross-site"}, {"Sec-Fetch-Site": "same-site"}):
            denied = await http.get("/api/v1/session", headers={"X-Shicai-Personal": "1", **headers})
            assert denied.status_code == 403 and not denied.cookies
        assert (await http.post("/api/v1/me/conversations/suggest", json={})).status_code == 403
        assert (await http.get("/api/v1/state")).status_code == 200
        store.personal_login.assert_not_called()
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app, client=("10.0.0.1", 5000)),
                                     base_url=ORIGIN) as remote:
            assert (await remote.get("/", headers={"X-Forwarded-For": "127.0.0.1"})).status_code == 403
        report = app.state.assistant_report.snapshot()
        assert report["simulated"] and report["current_policy"]["daily_limit"] is None
        assert report["current_policy"]["budget_units"] is None
