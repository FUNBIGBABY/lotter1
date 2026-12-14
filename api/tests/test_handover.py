"""File-side and command checks also run with the guest-only dependency set."""

import json
from datetime import timedelta
from unittest.mock import patch
from uuid import uuid4

import httpx
import pytest

from app.guest import create_guest_app
from app.handover import audit, main
from app.publication import DatabaseManifest, exclusive, publish, read_pointer, replace_pointer
from app.source import sample_feed
from app.sync import main as sync


@pytest.mark.parametrize("field", ["generation", "time", "missing", "gap", "prior", "cutoff", "evidence"])
def test_audit_covers_hidden_revisions_and_metadata(field):
    snapshot = sample_feed("corrected").read()
    other = snapshot.model_copy(deep=True)
    report = audit(snapshot, other)
    assert report["revisions"] == 101 and report["cutoffs"] == 2
    assert report["issues"] == 101 and report["gaps"] == 0
    if field == "generation":
        other.generation += 1
    elif field == "time":
        other.published_at += timedelta(microseconds=1)
    elif field == "missing":
        other.issues.pop()
    elif field == "gap":
        other.issues[1].previous_code = None
    elif field == "prior":
        other.issues[-2].revisions[0].blue = 16
    elif field == "cutoff":
        other.issues[-1].cutoff_at -= timedelta(microseconds=1)
    else:
        other.issues[0].revisions[0].source_ref = "fixture:different"
    with pytest.raises(ValueError):
        audit(snapshot, other)


@pytest.fixture
def store(tmp_path, monkeypatch):
    for key in ("SHICAI_SAMPLE_PHASE", "SHICAI_SNAPSHOT", "SHICAI_RELEASE",
                "SHICAI_SYNC_DSN", "SHICAI_READER_DSN"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("SHICAI_STORE", str(tmp_path))
    with exclusive(tmp_path):
        publish(tmp_path, sample_feed().read())
    return tmp_path


def point_to_db(store):
    with exclusive(store):
        pointer = DatabaseManifest(schema_version=2, stream_id=uuid4(), writer_id=uuid4(),
                                   baseline=read_pointer(store))
        replace_pointer(store, pointer)
    return pointer


def test_cli_requires_prior_version_and_respects_lock(store, capsys):
    args = ["--store", str(store)]
    before = read_pointer(store)
    with exclusive(store):
        assert main(["stage", *args]) == 3
    assert json.loads(capsys.readouterr().out) == {"status": "busy"}
    for command in (["activate"], ["activate", "--expected-generation", "1"],
                    ["rollback"], ["recover"], ["verify"], ["stage"]):
        assert main([*command, *args]) == 1
        assert json.loads(capsys.readouterr().out)["status"] == "error"
        assert read_pointer(store) == before


def test_failed_cli_never_echoes_dsn_or_writes_a_file(store, monkeypatch, capsys):
    monkeypatch.setenv("SHICAI_SYNC_DSN", "password=dummy invalid-secret")
    args = ["--store", str(store), "--expected-generation", "2"]
    assert main(["stage", *args]) == 1
    pointer = point_to_db(store)
    assert sync([*args, "--pause", "2026142", "--reason", "fixture"]) == 1
    captured = capsys.readouterr()
    assert "invalid-secret" not in captured.out + captured.err
    assert [json.loads(line)["status"] for line in captured.out.splitlines()] == ["error", "error"]
    assert read_pointer(store) == pointer and len(list(store.glob("snapshot-*.json"))) == 1


@pytest.mark.anyio
@pytest.mark.parametrize("anyio_backend", ["asyncio"])
async def test_guest_db_failure_does_not_serve_baseline_or_unlock_replay(store, monkeypatch, caplog):
    app = create_guest_app()
    monkeypatch.setenv("SHICAI_READER_DSN", "password=dummy invalid-secret")
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test/api/v1/"
    ) as client:
        pointer = point_to_db(store)
        for endpoint in ("state", "draws?from=2026043&to=2026142&generation=2"):
            response = await client.get(endpoint)
            assert response.status_code == 503 and response.headers["cache-control"] == "no-store"
            assert response.json()["error"]["code"] == "SNAPSHOT_UNAVAILABLE"
            assert "invalid-secret" not in response.text
        assert (await client.get("replay/2026142/history")).status_code == 403
        with exclusive(store):
            replace_pointer(store, pointer.baseline)
        with patch("app.source.datetime") as clock:
            clock.now.return_value = pointer.baseline.published_at
            assert (await client.get("state")).status_code == 200
    assert "invalid-secret" not in caplog.text
