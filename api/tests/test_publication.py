import json
import subprocess
import sys
from pathlib import Path

import pytest

from app import publication
from app.models import Snapshot
from app.publication import BusyError, exclusive, publish, read_current

ROOT = Path(__file__).resolve().parents[1]
FIRST = Snapshot.model_validate_json((ROOT / "examples/history.json").read_bytes())
SECOND = FIRST.model_copy(update={"generation": 2})


def test_process_lock_is_nonblocking_and_survives_stale_lockfile(tmp_path):
    code = """
import sys
from pathlib import Path
from app.publication import BusyError, exclusive

try:
    with exclusive(Path(sys.argv[1])):
        print("acquired")
except BusyError:
    print("busy")
"""

    def another_process():
        return subprocess.check_output([sys.executable, "-c", code, str(tmp_path)],
                                       cwd=ROOT, text=True, timeout=10).strip()

    with exclusive(tmp_path):
        assert another_process() == "busy"
        with pytest.raises(BusyError), exclusive(tmp_path):
            pytest.fail("double acquisition")
    assert another_process() == "acquired"


@pytest.mark.parametrize("changed", [False, True])
def test_failed_switch_preserves_generation_and_allows_retry(tmp_path, monkeypatch, changed):
    def interrupted(*_args):
        raise OSError("interrupted")

    with exclusive(tmp_path):
        assert read_current(tmp_path) is None
        publish(tmp_path, FIRST)
        old = (tmp_path / "current.json").read_bytes()
        with monkeypatch.context() as patch:
            patch.setattr(publication.os, "replace", interrupted)
            with pytest.raises(OSError, match="interrupted"):
                publish(tmp_path, SECOND)
        assert read_current(tmp_path) == FIRST
        assert (tmp_path / "current.json").read_bytes() == old
        assert not list(tmp_path.glob("*.tmp"))
        existing = {p: p.read_bytes() for p in tmp_path.glob("snapshot-*.json")}
        assert len(existing) == 2
        retry = SECOND.model_copy(update={"issues": FIRST.issues[:-1]}) if changed else SECOND
        publish(tmp_path, retry)
        assert read_current(tmp_path) == retry
        assert all(p.read_bytes() == data for p, data in existing.items())
        assert len(list(tmp_path.glob("snapshot-*.json"))) == 2 + int(changed)


def test_reject_generation_reuse_and_unvalidated_snapshot(tmp_path):
    with exclusive(tmp_path):
        publish(tmp_path, FIRST)
        with pytest.raises(ValueError):
            publish(tmp_path, FIRST)
        with pytest.raises(ValueError):
            publish(tmp_path, SECOND.model_copy(update={"issues": []}))
        assert read_current(tmp_path) == FIRST
        assert len(list(tmp_path.glob("snapshot-*.json"))) == 1


@pytest.mark.parametrize("damage", ["missing", "payload", "digest", "path", "time"])
def test_corrupt_publication_is_not_treated_as_first_run(tmp_path, damage):
    with exclusive(tmp_path):
        publish(tmp_path, FIRST)
    pointer = tmp_path / "current.json"
    target = next(tmp_path.glob("snapshot-*.json"))
    if damage == "missing":
        target.unlink()
    elif damage == "payload":
        target.write_bytes(SECOND.model_dump_json().encode())
    else:
        changes = {"digest": {"digest": "../other"}, "path": {"path": "../other"},
                   "time": {"published_at": "2027-01-01T00:00:00+08:00"}}
        data = json.loads(pointer.read_bytes())
        pointer.write_text(json.dumps({**data, **changes[damage]}), encoding="utf8")
    with pytest.raises((OSError, ValueError)):
        read_current(tmp_path)


def test_reader_keeps_one_snapshot_across_a_concurrent_publication(tmp_path, monkeypatch):
    with exclusive(tmp_path):
        publish(tmp_path, FIRST)
    original = Path.read_bytes

    def switch_after_manifest(path):
        data = original(path)
        if path.name == "current.json":
            monkeypatch.setattr(Path, "read_bytes", original)
            with exclusive(tmp_path):
                publish(tmp_path, SECOND)
        return data

    monkeypatch.setattr(Path, "read_bytes", switch_after_manifest)
    assert read_current(tmp_path) == FIRST
    assert read_current(tmp_path) == SECOND
