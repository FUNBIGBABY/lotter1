"""Exercise a real restart and a failed import against a disposable personal workspace."""

import argparse
import os
import socket
import subprocess
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from uuid import uuid4

from app.assistant_trial import options, trial_runtime
from app.guest_import import apply
from app.sheet_store import SheetStore
from app.sync_store import changes
from tests.native_postgres import API
from tests.personal_storage import personal_storage
from tests.rehearse_imports import batch, check, favorite, pick
from tests.serve_personal import WEB, make_site, running_site


def verify_database(storage, body):
    """Inject failure after the inserts. No picks, receipts or partial favorites may survive."""
    user = storage.owner_id
    with closing(SheetStore(storage.cluster.dsn("shicai_app"), storage.sheet_secret)) as sheets:
        if storage.fresh:
            broken = batch(0, picks=[pick(code="2026142")], favorites=[favorite()])
            before = changes(sheets, user)
            with patch("app.guest_import.record_changes", side_effect=RuntimeError("test rollback")):
                try:
                    apply(sheets, user, broken)
                except RuntimeError as error:
                    assert str(error) == "test rollback"
                else:
                    raise AssertionError("expected forced failure")
            assert changes(sheets, user) == before
            with storage.cluster.connect() as conn:
                assert conn.execute("""
                    SELECT (SELECT count(*) FROM shicai.import_receipt),
                           (SELECT count(*) FROM shicai.write_receipt),
                           (SELECT count(*) FROM shicai.pick),
                           (SELECT count(*) FROM shicai.favorite)
                """).fetchone() == (0, 0, 0, 0)
            check(sheets, user, body, 1, ["imported"])
        else:
            # A replay after service and PostgreSQL restart still has its
            # original outcome, even when subsequent edits advanced the cursor.
            check(sheets, user, body, 1, ["imported"], replayed=True)
            cursor = changes(sheets, user)["cursor"]
            retry = body.model_copy(update=dict(base_version=cursor, request_id=uuid4()))
            check(sheets, user, retry, cursor, ["duplicate"])
            assert len(sheets.get(user, "2026142")["picks"]) == 1


def exercise(pg_bin: Path, engine: str):
    work = API / "var"
    work.mkdir(exist_ok=True)
    with TemporaryDirectory(prefix="check-migration-", dir=work) as temp:
        root = Path(temp) / "personal"
        body = batch(0, favorites=[favorite("回执样本")])
        for stage in ("migrate", "restart"):
            with socket.socket() as sock, personal_storage(pg_bin, root) as storage:
                assert storage.fresh == (stage == "migrate")
                verify_database(storage, body)
                sock.bind(("127.0.0.1", 0))
                origin = "http://127.0.0.1:" + str(sock.getsockname()[1])
                assistant = trial_runtime(options(["--enable"]), enabled=True)
                with running_site(make_site(storage, origin, assistant), sock):
                    subprocess.run(["node", "scripts/check-personal-migration.mjs", engine, origin, stage],
                                   cwd=WEB, check=True, timeout=150,
                                   env={**os.environ, "SHICAI_MIGRATION_CHECK": origin})
        print(engine + " OK: rollback, restart, original receipt replay and duplicate suppression")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--pg-bin", type=Path, required=True)
    parser.add_argument("--browser", required=True, choices=("chrome", "webkit"))
    args = parser.parse_args()
    exercise(args.pg_bin.resolve(), args.browser)
