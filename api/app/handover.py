"""Stage, compare and switch a single local publication directory."""

import argparse
import json
import sys
from hashlib import sha256
from pathlib import Path
from secrets import randbits
from uuid import uuid4

from pydantic import ValidationError

from .db_draws import read_snapshot, write_snapshot
from .draw_store import binding, transaction
from .models import Snapshot
from .publication import (BusyError, DatabaseManifest, exclusive, read_file, read_pointer,
                          replace_pointer)

ACTIONS = ("stage", "verify", "activate", "rollback", "recover")


def audit(expected: Snapshot, candidate: Snapshot | None) -> dict:
    """Compare all fields, including unpublished revisions, gaps and timestamps."""
    if candidate is None or candidate.generation != expected.generation:
        raise ValueError("发布版本不同，请核实是否需要补齐或已有新写入")
    if candidate.published_at != expected.published_at or len(candidate.issues) != len(expected.issues):
        raise ValueError("发布时间或期数不一致")
    numbers = sha256()
    for left, right in zip(expected.issues, candidate.issues, strict=True):
        if left != right:
            raise ValueError(f"第 {left.code} 期记录不一致")
        row = [left.code, left.active_version, [[r.version, r.reds, r.blue] for r in left.revisions]]
        numbers.update((json.dumps(row, separators=(",", ":")) + "\n").encode())
    rows = expected.issues
    return dict(generation=expected.generation, issues=len(rows), first=rows[0].code, last=rows[-1].code,
                gaps=sum(row.previous_code is None for row in rows[1:]),
                revisions=sum(len(row.revisions) for row in rows),
                cutoffs=sum(row.cutoff_at is not None for row in rows), numbers_sha256=numbers.hexdigest())


def _verify(snapshot: Snapshot, *, writer=None) -> dict:
    with transaction() as reader:
        identity = binding(reader)
        if not identity or (writer and identity != binding(writer)):
            raise ValueError("请确认读写连接指向同一批数据")
        if writer:
            # Restored copies can have the very same rows and UUIDs. A newly
            # acquired lock is visible only to sessions on the same live DB.
            key = (randbits(63),)
            probe = "SELECT pg_try_advisory_xact_lock(%s::bigint)"
            if not writer.execute(probe, key).fetchone()[0] or reader.execute(probe, key).fetchone()[0]:
                raise ValueError("读写连接未通过同库检查")
        elif identity[1] is not None:
            raise ValueError("数据库已被接管")
        return audit(snapshot, read_snapshot(reader))


def handover(store: Path, action: str, *, expected_generation: int | None = None) -> dict:
    if action not in ACTIONS or not store.is_dir():
        raise ValueError("请指定有效操作和已有发布目录")
    with exclusive(store):
        pointer = read_pointer(store)
        if pointer is None:
            raise ValueError("尚无发布清单")
        active = isinstance(pointer, DatabaseManifest)
        if active != (action in ("rollback", "recover")):
            raise ValueError("请选择与当前发布清单相符的操作")
        baseline = pointer.baseline if active else pointer
        if (action in ("activate", "rollback", "recover") or expected_generation is not None) and (
                expected_generation != baseline.generation):
            raise ValueError("请指定核对过的文件发布版本")
        snapshot = read_file(store, baseline)
        if action == "verify":
            return dict(status="verified", **_verify(snapshot))

        with transaction(sync=True) as writer:
            identity = binding(writer)
            if active:
                # A failed activation commit or an interrupted rollback leaves
                # the pointer fenced. Only this exact, unchanged stream may exit.
                token = pointer.writer_id if action == "rollback" else None
                if identity != (pointer.stream_id, token):
                    raise ValueError("不能回退其他数据库或发布目录")
                report = audit(snapshot, read_snapshot(writer))
                _verify(snapshot, writer=writer)
                if token is not None:
                    writer.execute("UPDATE shicai.publication SET writer_id = NULL WHERE singleton")
            elif identity and identity[1] is not None:
                raise ValueError("数据库已被其他发布目录接管")
            elif action == "stage":
                changed = write_snapshot(writer, snapshot, allow_gap=True)
                return dict(status="staged" if changed else "unchanged", **audit(snapshot, read_snapshot(writer)))
            else:
                audit(snapshot, read_snapshot(writer))
                report = _verify(snapshot, writer=writer)
                token = uuid4()
                writer.execute("UPDATE shicai.publication SET writer_id = %s WHERE singleton", (token,))
                # Fence file writers before committing permission for DB writes.
                replace_pointer(store, DatabaseManifest(schema_version=2, stream_id=identity[0],
                                                        writer_id=token, baseline=baseline))
                return dict(status="activated", **report)

        # Release the DB writer before permitting file publication. A crash in
        # between leaves neither enabled. Explicit recovery revalidates the data.
        replace_pointer(store, baseline)
        return dict(status="rolled_back" if action == "rollback" else "recovered", **report)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="拾彩公开开奖数据接管", allow_abbrev=False)
    parser.add_argument("action", choices=ACTIONS)
    parser.add_argument("--store", type=Path, required=True, help="唯一的本地快照发布目录")
    parser.add_argument("--expected-generation", type=int, help="切换或回退必填，使用对账的文件版本")
    args = parser.parse_args(argv)
    try:
        result, code = handover(**vars(args)), 0
    except BusyError:
        result, code = {"status": "busy"}, 3
    except (ValidationError, OSError):
        result, code = {"status": "error", "message": "清单、快照或文件操作异常"}, 1
    except ValueError as exc:
        result, code = {"status": "error", "message": str(exc)}, 1
    print(json.dumps(result, ensure_ascii=not sys.stdout.isatty()))
    return code


if __name__ == "__main__":
    sys.exit(main())
