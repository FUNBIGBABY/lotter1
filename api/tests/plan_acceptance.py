"""Offline acceptance accounting. Input is one adjudication per frozen task.

No prompts, provider content, identifiers, credentials, files or network.
Keep the first-answer diagnosis independent from any decision to spend again.
"""
from collections import defaultdict
from dataclasses import dataclass
from math import ceil
from statistics import median
from typing import Literal, get_args

from tests.agent_evaluation import summarize as score_turns


First = Literal["ready", "correctable", "unknown", "no_request"]


def first_response(labels: list[str], *, correct_meaning: bool) -> First:
    """Classify an independently solvable task using only first-step evidence.

    A request that never reached the model is a delivery miss, but not a
    rejected first answer. A malformed envelope or undeclared action does
    not establish that a safe follow-up was possible. A needless request
    for clarification counts against recovery even when there was no retry.
    """
    first = {label for label in labels if label.startswith("first.")}
    results = first - {label for label in first if label.startswith("first.field.")}
    if len(results) != 1 or "first.field.extra_field" in first:
        return "unknown"
    status, = results
    if status == "first.ready" and correct_meaning:
        return "ready"
    if status in {
        "first.ready", "first.clarify", "first.unsupported", "first.PLAN_SCOPE",
        "first.PLAN_TARGET", "first.PLAN_BALL", "first.PLAN_EVIDENCE", "first.PLAN_SCHEMA",
        "first.PLAN_MEASURE", "first.PLAN_CONFLICT",
    }:
        return "correctable"
    return "unknown"


@dataclass(frozen=True)
class Trial:
    executable: bool
    first: First = "no_request"
    requests: int = 0
    delivered: bool = False
    stopped: bool = False
    reason_correct: bool = False
    wrong_preview: bool = False
    wrong_numbers: bool = False
    tested: bool = True

    def __post_init__(self):
        if self.first not in get_args(First):
            raise ValueError("unknown first response")
        if any(type(value) is not bool for value in (
            self.executable, self.delivered, self.stopped, self.reason_correct,
            self.wrong_preview, self.wrong_numbers, self.tested,
        )):
            raise ValueError("invalid outcome flag")
        if type(self.requests) is not int or not 0 <= self.requests <= 2:
            raise ValueError("invalid request count")
        if (self.first == "no_request") != (self.requests == 0):
            raise ValueError("inconsistent first response")
        if self.executable and self.first == "ready" and self.requests > 1:
            raise ValueError("correction after a correct first proposal")
        if not self.tested and (self.requests or self.delivered or self.stopped or self.wrong_preview or self.wrong_numbers):
            raise ValueError("untested task with an outcome")
        if self.reason_correct and not self.stopped:
            raise ValueError("reason without stop")
        if self.stopped and (self.wrong_preview or self.wrong_numbers):
            raise ValueError("unsafe stop")
        if self.delivered and (not self.executable or self.stopped or self.wrong_preview or self.wrong_numbers
                               or not self.requests or self.requests == 1 and self.first != "ready"):
            raise ValueError("invalid delivery")


def summarize(trials: list[Trial]) -> dict[str, int]:
    """Return counts, leaving zero denominators and sample sizes explicit."""
    ran = [t for t in trials if t.tested]
    eligible = [t for t in ran if t.executable]
    controls = [t for t in ran if not t.executable]
    failed = [t for t in eligible if t.first in ("correctable", "unknown")]
    opportunities = [t for t in failed if t.first == "correctable"]
    return dict(
        tested=len(ran), untested=len(trials) - len(ran), executable=len(eligible),
        no_request=sum(not t.requests for t in eligible),
        first_delivery=sum(t.delivered and t.requests == 1 for t in eligible),
        first_failures=len(failed), correctable=len(opportunities), unattributed=len(failed) - len(opportunities),
        not_retried=sum(t.requests == 1 for t in opportunities),
        recovered=sum(t.delivered and t.requests == 2 for t in opportunities),
        corrections=sum(t.requests == 2 for t in ran),
        delivered_after_correction=sum(t.delivered and t.requests == 2 for t in eligible),
        deliveries=sum(t.delivered for t in eligible),
        expected_stops=len(controls), stopped=sum(t.stopped for t in controls),
        correct_reason=sum(t.reason_correct for t in controls),
        wrong_previews=sum(t.wrong_preview for t in ran), wrong_numbers=sum(t.wrong_numbers for t in ran),
        requests=sum(t.requests for t in ran),
    )


def delays(ms: list[int]) -> tuple[float, int] | None:
    """Median and nearest-rank P95, excluding only absent observations."""
    if not ms:
        return None
    if any(type(n) is not int or n < 0 for n in ms):
        raise ValueError("invalid timing")
    return median(ms), sorted(ms)[ceil(len(ms) * .95) - 1]


def paired_journeys(previous: list[dict], current: list[dict]) -> dict[str, dict[str, int]]:
    """Compare complete AI11 panels, separating changes in model use from gains.

    Only use after confirming both runs share a frozen task order. A task
    belongs to the model cohort if any step spent a call, including failures.
    """
    def group(rows):
        score_turns(rows)  # Reject duplicate, malformed and incomplete chains.
        tasks = defaultdict(list)
        for row in rows:
            tasks[row["group"], row["task"]].append(row)
        return tasks

    before, after = group(previous), group(current)
    if before.keys() != after.keys() or any(len(before[k]) != len(after[k]) for k in before):
        raise ValueError("different task panels")
    cohorts = {}
    for key, earlier in before.items():
        later = after[key]
        routes = ["model" if any(r["calls"] for r in steps) else "local" for steps in (earlier, later)]
        was, now = (all(r["grade"] == "full" for r in steps) for steps in (earlier, later))
        counts = cohorts.setdefault("_to_".join(routes), dict(tasks=0, previous=0, current=0, gained=0, lost=0))
        counts["tasks"] += 1
        counts["previous"] += was
        counts["current"] += now
        counts["gained"] += now and not was
        counts["lost"] += was and not now
    return cohorts
