"""Offline AI11 scoring of anonymous, independently graded turns. No model or database access.

From api, run python -m tests.agent_evaluation results.jsonl --expect-tasks N --expect-turns M.
One task ID per chain within its group, including separate IDs for paired mode runs.
Costs and call counts are per-turn deltas. Latency covers the entire turn, including failures.
"""

import argparse
import json
from collections import Counter, defaultdict
from pathlib import Path
from statistics import median

CHOICES = {
    "group": ("baseline", "novel", "modes"),
    "mode": ("quick", "smart", "deep", "local"),
    "route": ("local", "direct", "tool"),
    "grade": ("full", "partial", "miss", "blocked"),
}
POSITIVE = {"task", "step", "steps", "rss_kib"}
TOTALS = ("calls", "failed", "micro_cny", "held_micro_cny")
NUMBERS = POSITIVE | {"ms", *TOTALS}
FIELDS = NUMBERS | CHOICES.keys()


def _unique_keys(pairs):
    data = dict(pairs)
    if len(data) != len(pairs):
        raise ValueError
    return data


def read_jsonl(path: Path):
    with path.open("rb") as stream:
        for index, line in enumerate(stream, 1):
            try:
                yield json.loads(line.decode("utf-8"), object_pairs_hook=_unique_keys)
            except (ValueError, RecursionError):
                # A malformed input may contain private data. Never echo its text.
                raise ValueError(f"Invalid JSON on line {index}") from None


def _valid(row):
    if type(row) is not dict or row.keys() != FIELDS:
        return False
    if any(row[key] not in allowed for key, allowed in CHOICES.items()):
        return False
    if any(type(row[key]) is not int or row[key] < int(key in POSITIVE) for key in NUMBERS):
        return False
    if row["step"] > row["steps"] or row["failed"] > row["calls"]:
        return False
    if row["route"] == "local":
        return all(row[key] == 0 for key in TOTALS)
    # A cancelled or blocked model task may stop before its first outbound call.
    return row["mode"] != "local" and (row["calls"] > 0 or not (row["micro_cny"] or row["held_micro_cny"]))


def _task(row):
    return row["group"], row["task"]


def summarize(rows, *, expected_tasks=None, expected_turns=None):
    """A chain succeeds only when every expected step was graded full."""
    turns = []
    chains = defaultdict(dict)
    for index, row in enumerate(rows, 1):
        if not _valid(row):
            raise ValueError(f"Invalid evaluation fields on line {index}")
        chain = chains[_task(row)]
        if row["step"] in chain:
            raise ValueError(f"Duplicate step on line {index}")
        turns.append(row)
        chain[row["step"]] = row
    if not turns or (expected_turns is not None and (type(expected_turns) is not int or expected_turns != len(turns))):
        raise ValueError("Unexpected turn count")
    if expected_tasks is not None and (type(expected_tasks) is not int or expected_tasks != len(chains)):
        raise ValueError("Unexpected task count")
    # Unique positive steps bounded by the common length prove coverage of 1..steps.
    if any(row["steps"] != len(chains[_task(row)]) for row in turns):
        raise ValueError("Incomplete or inconsistent chain")
    passed = {key for key, chain in chains.items() if all(r["grade"] == "full" for r in chain.values())}
    called = {_task(r) for r in turns if r["calls"] > 0}

    def metrics(items):
        grades = Counter(r["grade"] for r in items)
        times = sorted(r["ms"] for r in items)
        # A mixed chain counts once in each mode/route it touched. Judge the
        # whole chain even if only its successful steps landed in this bucket.
        tasks = {_task(r) for r in items}
        multi = {key for key in tasks if len(chains[key]) > 1}
        model = tasks & called
        return {
            "turns": len(items),
            **{grade: grades[grade] for grade in CHOICES["grade"]},
            "tasks": len(tasks), "completed": len(tasks & passed),
            "model_tasks": len(model), "model_completed": len(model & passed),
            "multi_tasks": len(multi), "multi_completed": len(multi & passed),
            "median_ms": median(times), "p95_ms": times[(95 * len(times) - 1) // 100],
            **{key: sum(r[key] for r in items) for key in TOTALS},
            "peak_rss_kib": max(r["rss_kib"] for r in items),
        }

    def breakdown(items):
        return {
            "by_" + field: {
                value: metrics(bucket) for value in CHOICES[field]
                if (bucket := [r for r in items if r[field] == value])
            } for field in ("mode", "route")
        }

    groups = defaultdict(list)
    for row in turns:
        groups[row["group"]].append(row)
    return {
        "overall": metrics(turns),
        "by_group": {group: metrics(items) for group, items in groups.items()},
        **breakdown(turns),
        "groups": {group: breakdown(items) for group, items in groups.items()},
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("path", type=Path)
    parser.add_argument("--expect-tasks", type=int)
    parser.add_argument("--expect-turns", type=int)
    args = parser.parse_args()
    try:
        report = summarize(read_jsonl(args.path), expected_tasks=args.expect_tasks, expected_turns=args.expect_turns)
    except OSError:
        parser.error("Cannot read evaluation file")
    except ValueError as exc:
        parser.error(str(exc))
    print(json.dumps(report, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
