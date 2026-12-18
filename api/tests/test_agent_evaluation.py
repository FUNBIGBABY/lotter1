import json
import sys

import pytest

from tests.agent_evaluation import main, read_jsonl, summarize


def turn(**changes):
    return dict(group="baseline", task=1, step=1, steps=1, mode="smart", route="direct", grade="full",
                ms=100, calls=1, failed=0, micro_cny=2500, held_micro_cny=0, rss_kib=50000) | changes


def local(**changes):
    return turn(route="local", mode="local", calls=0, micro_cny=0) | changes


def test_chain_quality_is_independent_of_transport_and_uses_every_step_across_routes():
    rows = [
        turn(steps=3),
        turn(steps=3, step=2, mode="deep", route="tool", calls=2, ms=500, rss_kib=64000),
        local(steps=3, step=3, grade="partial", ms=20),
        local(task=2, ms=30),
        turn(task=3, steps=2, mode="quick", route="tool", ms=105),
        local(task=3, steps=2, step=2, ms=25),
        turn(task=4, grade="blocked", failed=1, ms=1000, micro_cny=0, held_micro_cny=8000),
        turn(task=5, grade="miss", ms=125),
    ]
    report = summarize(reversed(rows), expected_tasks=5, expected_turns=8)
    assert report["overall"] == report["by_group"]["baseline"] == {
        "turns": 8, "full": 5, "partial": 1, "miss": 1, "blocked": 1,
        "tasks": 5, "completed": 2, "model_tasks": 4, "model_completed": 1,
        "multi_tasks": 2, "multi_completed": 1,
        "calls": 6, "failed": 1, "micro_cny": 10000, "held_micro_cny": 8000,
        "median_ms": 102.5, "p95_ms": 1000, "peak_rss_kib": 64000,
    }
    # The deep tool step passed, but its later local step did not.
    assert report["by_mode"]["deep"]["full"] == 1
    assert report["by_mode"]["deep"]["completed"] == 0
    assert report["by_route"]["tool"]["model_completed"] == 1
    assert report["by_route"]["local"]["calls"] == 0
    assert report["by_route"]["local"]["model_tasks"] == 2
    assert report["groups"]["baseline"]["by_route"] == report["by_route"]


def test_distinct_groups_and_local_preflight_do_not_inflate_model_task_denominator():
    report = summarize([local(), local(group="modes", mode="deep"),
                        turn(group="novel", grade="blocked", calls=0, micro_cny=0)])
    assert report["overall"]["tasks"] == 3
    assert report["overall"]["completed"] == 2
    assert report["overall"]["model_tasks"] == 0
    assert report["groups"]["modes"]["by_mode"]["deep"]["full"] == 1
    assert report["groups"]["novel"]["by_route"]["direct"]["blocked"] == 1


def test_p95_is_nearest_rank_and_includes_unsuccessful_turns():
    rows = [turn(task=n, ms=n, grade="miss" if n >= 19 else "full") for n in range(1, 21)]
    report = summarize(rows)
    assert report["overall"]["p95_ms"] == 19
    assert report["overall"]["median_ms"] == 10.5


@pytest.mark.parametrize("rows", [
    [], [turn(), turn()], [turn(steps=2)], [turn(step=2, steps=2)],
    [turn(steps=3), turn(steps=3, step=3)], [turn(), turn(step=2, steps=2)],
    [turn(steps=2), turn(mode="deep", steps=2)],
    [turn(steps=2), turn(group="novel", steps=2, step=2)],
])
def test_rejects_missing_duplicate_or_inconsistent_steps(rows):
    with pytest.raises(ValueError):
        summarize(rows)


@pytest.mark.parametrize("expected", [
    {"expected_turns": 2}, {"expected_tasks": 2}, {"expected_turns": True}, {"expected_tasks": 1.0},
])
def test_expected_totals_detect_a_whole_missing_final_task(expected):
    with pytest.raises(ValueError):
        summarize([turn()], **expected)


@pytest.mark.parametrize("row", [
    None, [], {}, turn(group="actual"), turn(mode="fast"), turn(route="other"), turn(grade="success"),
    turn(task=True), turn(step=0), turn(step=2), turn(steps="1"), turn(rss_kib=0), turn(calls=1.0),
    turn(ms=-1), turn(failed=2), turn(held_micro_cny=-1), turn(micro_cny=False),
    local(calls=1), local(micro_cny=1), local(held_micro_cny=1), turn(mode="local"),
    turn(calls=0), turn(question="private"), {k: v for k, v in turn().items() if k != "ms"},
])
def test_only_accept_exact_anonymous_schema_and_consistent_per_turn_usage(row):
    with pytest.raises(ValueError, match="line 1"):
        summarize([row])


@pytest.mark.parametrize("bad", [
    b"{private", b"\xff", b"", b'{"private":1}', json.dumps(turn()).replace('"ms":', '"ms": 1, "ms":').encode(),
])
def test_cli_rejects_invalid_lines_without_echoing_contents(tmp_path, monkeypatch, capsys, bad):
    path = tmp_path / "turns.jsonl"
    path.write_bytes(json.dumps(turn()).encode() + b"\n" + bad + b"\n")
    monkeypatch.setattr(sys, "argv", ["evaluation", str(path)])
    with pytest.raises(SystemExit) as error:
        main()
    captured = capsys.readouterr()
    assert error.value.code == 2 and not captured.out
    assert "line 2" in captured.err and "private" not in captured.err


def test_cli_emits_only_aggregates(tmp_path, monkeypatch, capsys):
    path = tmp_path / "turns.jsonl"
    path.write_text(json.dumps(turn(task=999999)), encoding="utf-8")
    monkeypatch.setattr(sys, "argv", ["evaluation", str(path), "--expect-tasks", "1", "--expect-turns", "1"])
    main()
    output = capsys.readouterr().out
    assert json.loads(output) == summarize(read_jsonl(path))
    assert "999999" not in output
