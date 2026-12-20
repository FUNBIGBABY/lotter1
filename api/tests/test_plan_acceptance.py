"""Frozen denominators for planning and multi-turn acceptance, entirely offline."""
import pytest

from tests.plan_acceptance import Trial, delays, first_response, paired_journeys, summarize


@pytest.mark.parametrize("later", [
    ["eligible", "repair.patch", "second.ready"], ["ineligible", "skip.invalid"],
    ["eligible", "skip.budget"], ["repair.rebuild", "second.PLAN_SCHEMA"],
])
def test_correctability_cannot_be_inferred_from_the_correction(later):
    assert first_response(["first.PLAN_TARGET", *later], correct_meaning=False) == "correctable"


@pytest.mark.parametrize("labels,expected", [
    ([], "unknown"),
    (["first.PLAN_ENVELOPE"], "unknown"),
    (["first.PLAN_SCHEMA", "first.field.extra_field"], "unknown"),
    (["first.PLAN_SCHEMA", "first.field.rules"], "correctable"),
    (["first.clarify"], "correctable"),
    (["first.unsupported"], "correctable"),
    (["first.ready"], "correctable"),
])
def test_classify_solvable_first_failures_using_the_diagnosis_only(labels, expected):
    assert first_response(labels, correct_meaning=False) == expected


def test_recovery_delivery_and_legacy_rates_keep_different_denominators():
    assert first_response(["first.ready"], correct_meaning=True) == "ready"
    scores = summarize([
        Trial(True, "ready", 1, delivered=True),
        Trial(True, "correctable", 2, delivered=True),
        Trial(True, "correctable", 1),
        Trial(True, "correctable", 2, wrong_preview=True),
        Trial(True, "unknown", 1),
        Trial(True),  # locally blocked at entry
        Trial(True, "ready", 1, wrong_numbers=True),
        Trial(False, "ready", 1, stopped=True, reason_correct=True),
        Trial(False, stopped=True),
        Trial(False, "ready", 2, wrong_preview=True),
        Trial(True, tested=False),
    ])
    assert scores == dict(tested=10, untested=1, executable=7, no_request=1, first_delivery=1,
                          first_failures=4, correctable=3, unattributed=1, not_retried=1, recovered=1,
                          corrections=3, delivered_after_correction=1, deliveries=2, expected_stops=3,
                          stopped=2, correct_reason=1, wrong_previews=2, wrong_numbers=1, requests=11)


@pytest.mark.parametrize("fields", [
    dict(requests=3), dict(requests=True), dict(requests=1), dict(first="ready"),
    dict(delivered=True), dict(reason_correct=True), dict(wrong_preview=True, stopped=True),
    dict(tested=False, wrong_numbers=True), dict(first="other", requests=1),
    dict(first="ready", requests=2), dict(first="unknown", requests=1, delivered=True),
    dict(wrong_preview="false"),
])
def test_reject_contradictory_records(fields):
    with pytest.raises(ValueError):
        Trial(True, **fields)


def turn(task, grade, calls=0, *, step=1, steps=1):
    return dict(group="baseline", task=task, step=step, steps=steps, grade=grade,
                mode="smart" if calls else "local", route="direct" if calls else "local",
                calls=calls, failed=int(grade == "blocked" and calls > 0),
                micro_cny=calls, held_micro_cny=0, ms=10, rss_kib=20)


def test_paired_tasks_include_free_followups_and_isolate_changes_in_model_use():
    previous = [
        turn(1, "full", 1, steps=2), turn(1, "miss", step=2, steps=2),
        turn(2, "full", 1), turn(3, "miss"), turn(4, "partial", 1), turn(5, "full"),
    ]
    current = [
        turn(5, "full"), turn(3, "full", 1), turn(4, "full"), turn(2, "blocked", 1),
        turn(1, "full", 2, steps=2), turn(1, "full", step=2, steps=2),
    ]
    assert paired_journeys(previous, current) == {
        "model_to_model": dict(tasks=2, previous=1, current=1, gained=1, lost=1),
        "local_to_model": dict(tasks=1, previous=0, current=1, gained=1, lost=0),
        "model_to_local": dict(tasks=1, previous=0, current=1, gained=1, lost=0),
        "local_to_local": dict(tasks=1, previous=1, current=1, gained=0, lost=0),
    }


@pytest.mark.parametrize("current", [
    [turn(2, "full")],
    [turn(1, "full", steps=2)],
    [turn(1, "full", steps=2), turn(1, "miss", steps=2, step=2)],
    [turn(1, "full"), turn(1, "full")],
])
def test_paired_tasks_reject_missing_or_mismatched_chains(current):
    with pytest.raises(ValueError):
        paired_journeys([turn(1, "full")], current)


def test_latency_uses_nearest_rank_and_missing_data_has_no_latency():
    assert delays([]) is None
    assert delays([0]) == (0, 0)
    assert delays(list(range(20, 0, -1))) == (10.5, 19)
    with pytest.raises(ValueError):
        delays([-1])
