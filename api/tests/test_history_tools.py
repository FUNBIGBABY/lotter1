"""AI07 read-only window arithmetic and disclosure tests, without network or storage."""

import json

import pytest
from pydantic import ValidationError

from app.assistant_models import SuggestionInput, prepare
from app.assistant_text import validate_answer
from app.history_tools import (HistoryQuery, HistoryResult, build_history, execute_history, history_reason,
                               history_tools)
from app.service import ApiError
from tests.test_assistant_analysis import ADVANCED, history

EMPTY = {"reds": [], "blue": None}
DRAFT = dict(locked=EMPTY, pick=EMPTY, excluded=dict(reds=[], blues=[]))
BASE = dict(from_issue="2026132", to_issue="2026136")
FREQ = dict(metric="frequency", color="red", number=None, baseline=None)
BODY = ADVANCED | dict(agent_mode="smart", draft=DRAFT, from_issue="2026137", history_query=FREQ,
                       message="这几期有哪些红球出现得多？")


def request_for(**query):
    return SuggestionInput.model_validate(BODY | dict(history_query=FREQ | query))


def receipt(plan, name):
    return HistoryResult(query=plan.query, recent=plan.recent, baseline=plan.baseline,
                         boundary_gap=plan.boundary_gap, tools=[name], requests=2, fallback=False)


@pytest.mark.parametrize("change", [
    dict(color="both", number=1), dict(color="blue", number=17), dict(number=34), dict(number=True),
    dict(number=0), dict(number="1"), dict(metric="overview", number=1), dict(metric="repeat", number=1),
    dict(metric="draws"), dict(metric="draws", color="both", baseline=BASE), dict(metric="omissions"),
    dict(baseline=BASE | dict(exclude=[1])), dict(ignored=True),
])
def test_history_queries_are_explicit_and_narrow(change):
    with pytest.raises(ValidationError):
        HistoryQuery.model_validate(FREQ | change)


@pytest.mark.parametrize("change", [
    dict(history_query=None), dict(action="complete"), dict(agent_mode=None), dict(provider_consent=None),
    dict(analysis_consent=None), dict(question_consent=False), dict(message=""), dict(tool_task="generate_ticket"),
    dict(count=2),
])
def test_build_requires_confirmation_before_reading_any_rows(change):
    data = request_for().model_copy(update=change)
    with pytest.raises(ApiError, match="INVALID_QUERY"):
        build_history(None, data)


def test_verified_frequency_suffix_and_repeat_use_different_samples():
    view = history()
    rows = view.history[-5:]
    rows[0].gap_before = True  # Outside the range.
    rows[1].result_state = "review"
    rows[3].previous_code = None
    rows[4].blue = rows[3].blue
    plan = build_history(view, request_for(metric="overview", color="both"))
    win = plan.recent
    assert (win.verified, win.skipped, win.gaps, win.suffix) == (4, 1, 1, 2)
    assert (win.comparable, win.red_repeat, win.blue_repeat) == (1, 1, 1)
    assert win.red_counts[1] == 2 and win.red_omissions[1] == 2  # Prior hits cannot bridge the gap.
    assert win.red_omissions[0] == 1 and win.red_omissions[9] == 0
    assert win.blue_counts[1] == 2 and win.blue_omissions[1] == 0
    assert "至少遗漏 2 期" in history_reason(build_history(view, request_for(metric="omission", number=2)))
    rows[-1].result_state = "pending"
    tail = build_history(view, request_for(metric="omission"))
    assert tail.recent.suffix == tail.recent.comparable == 0
    assert tail.recent.red_omissions == [None] * 33 and tail.recent.blue_omissions == [None] * 16
    assert "遗漏未知" in history_reason(tail)
    assert "无可比" in history_reason(build_history(view, request_for(metric="overview")))
    with pytest.raises(ApiError, match="INVALID_QUERY"):
        build_history(view, request_for(metric="repeat"))


def test_compare_periods_ranks_rates_with_verified_denominators_and_ties():
    view = history()
    old = view.history[-10:-5]
    newer = view.history[-5:]
    for draw in old:
        draw.reds = [1, 2, 3, 4, 5, 6]
    for draw in newer:
        draw.reds = [1, 2, 3, 4, 7, 8]
    newer[0].gap_before = True
    newer[2].result_state = "review"
    plan = build_history(view, request_for(baseline=BASE))
    assert plan.boundary_gap and not plan.recent.gaps and not plan.baseline.gaps
    assert plan.recent.comparable == 2 and plan.baseline.comparable == 4
    text = history_reason(plan)
    assert "07、08 的升幅并列最大（100.00 个百分点）" in text
    assert "05、06 的降幅并列最大" in text and "交界有缺口" in text
    assert "持平（基准 5/5，主段 4/4）" in history_reason(build_history(view, request_for(number=1, baseline=BASE)))
    rows = execute_history(plan, "compare_periods", dict(metric="frequency", color="red"))
    assert rows["boundary_gap"] is True
    assert rows["recent"]["red_counts"][:8] == [4, 4, 4, 4, 0, 0, 4, 4]
    assert rows["baseline"]["red_counts"][:8] == [5, 5, 5, 5, 5, 5, 0, 0]
    assert all("blue" not in key and "draws" not in key for key in rows["baseline"])


def test_nested_range_uses_the_same_snapshot_and_rechecks_corrections():
    view = history()
    data = request_for(baseline=BASE | dict(to_issue="2026141"))
    original = build_history(view, data)
    assert original.baseline.verified == 10 and not original.boundary_gap
    assert original.recent.red_counts[0] == 1 and original.baseline.red_counts[0] == 3
    view.history[-1].reds[0] = 1
    view.generation += 1
    with pytest.raises(ApiError, match="STALE_GENERATION"):
        build_history(view, data)
    updated = build_history(view, data.model_copy(update=dict(generation=view.generation)))
    assert updated.recent.red_counts[0] == 2 and updated.baseline.red_counts[0] == 4
    view.current = None
    with pytest.raises(ApiError, match="STALE_ISSUE"):
        build_history(view, data.model_copy(update=dict(generation=view.generation)))


@pytest.mark.parametrize("start,end", [("2026132", "2026135"), ("2026132", "2026137"),
                                        ("2026137", "2026141"), ("2026138", "2026141")])
def test_disjoint_skips_partial_overlap_and_non_longer_baselines_fail(start, end):
    data = request_for(baseline=dict(from_issue=start, to_issue=end))
    with pytest.raises(ApiError, match="INVALID_QUERY"):
        build_history(history(), data)


def test_even_one_older_row_outside_latest_hundred_is_forbidden():
    view = history()
    for code in ("000002", "000001"):
        view.history.insert(0, view.history[0].model_copy(update=dict(code=code)))
    assert len(view.history) == 101
    with pytest.raises(ApiError, match="INVALID_QUERY"):
        build_history(view, request_for(baseline=BASE | dict(from_issue="000001")))
    with pytest.raises(ApiError, match="INVALID_QUERY"):
        build_history(view, request_for().model_copy(update=dict(from_issue="000001", to_issue="000002")))
    assert build_history(view, request_for(baseline=BASE | dict(from_issue="000002"))).baseline


def test_no_verified_baseline_or_missing_results_fail_closed():
    view = history()
    for row in view.history[-10:-5]:
        row.result_state = "review"
    with pytest.raises(ApiError, match="NO_VERIFIED_DRAWS"):
        build_history(view, request_for(baseline=BASE))
    view.history[-1].blue = None
    with pytest.raises(ApiError, match="NO_VERIFIED_DRAWS"):
        build_history(view, request_for())


def test_raw_draws_require_an_explicit_fully_verified_short_window():
    view = history()
    data = request_for(metric="draws", color="both")
    plan = build_history(view, data)
    assert not history_tools(plan)[0]["function"]["parameters"]["properties"]
    raw = execute_history(plan, "get_draws", {})["recent"]
    assert raw["draws"] == [r.model_dump(include={"code", "reds", "blue"}) for r in view.history[-5:]]
    assert "red_counts" not in raw
    with pytest.raises(ApiError, match="INVALID_QUERY"):
        build_history(view, data.model_copy(update=dict(from_issue="2026136")))
    view.history[-3].result_state = "pending"
    with pytest.raises(ApiError, match="NO_VERIFIED_DRAWS"):
        build_history(view, data)


def test_single_number_exposes_only_its_confirmed_fact_and_cannot_widen_scope():
    plan = build_history(history(), request_for(metric="omission", color="blue", number=1))
    fn = history_tools(plan)[0]["function"]
    params = fn["parameters"]
    args = {key: spec["enum"][0] for key, spec in params["properties"].items()}
    assert args == dict(metric="omission", color="blue", number=1)
    assert not params["additionalProperties"] and set(params["required"]) == args.keys()
    result = execute_history(plan, "get_statistics", args)
    assert result["recent"] == dict(from_issue="2026137", to_issue="2026141", verified=5, skipped=0, gaps=0,
                                    suffix=5, blue_omissions=0)
    for name in ("get_draws", "get_previous_draw", "compare_periods", "get_ticket_facts", None):
        with pytest.raises(ValueError):
            execute_history(plan, name, args)
    for bad in ({}, None, [], args | {"color": "both"}, args | {"from_issue": "2026129"},
                args | {"metric": "frequency"}, args | {"number": True}, args | {"number": 1.0}):
        with pytest.raises(ValueError):
            execute_history(plan, "get_statistics", bad)


@pytest.mark.parametrize("query", [
    dict(metric="draws", color="both"), dict(metric="overview", color="both"), dict(number=1),
    dict(metric="frequency", color="both"), dict(metric="repeat", color="both", baseline=BASE),
    dict(metric="overview", color="both", baseline=BASE), dict(number=5, baseline=BASE),
    dict(metric="omission", color="blue", number=1, baseline=BASE),
])
def test_answer_anchor_and_receipt_survive_live_and_archived_validation(query):
    view, data = history(), request_for(**query)
    plan = build_history(view, data)
    reason = history_reason(plan)
    stats = prepare(view, data).frequencies()
    validate_answer(reason, stats, data.message, agent=True)
    validate_answer(reason, stats, agent=True)
    fn = history_tools(plan)[0]["function"]
    args = {key: spec["enum"][0] for key, spec in fn["parameters"]["properties"].items()}
    wire = json.dumps(execute_history(plan, fn["name"], args))
    assert len(wire) < 1800 and ("draws" in wire) == (query.get("metric") == "draws")
    result = receipt(plan, fn["name"])
    assert HistoryResult.model_validate_json(result.model_dump_json()) == result
    raw = result.model_dump()
    for bad in (dict(requests=True), dict(requests=1), dict(tools=[]), dict(tools=["get_draws", "get_statistics"]),
                dict(recent=raw["recent"] | {"verified": 1}), dict(recent=raw["recent"] | {"suffix": 100})):
        with pytest.raises(ValidationError):
            HistoryResult.model_validate(raw | bad)
