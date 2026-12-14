"""Validate the adapter boundary with untrusted structured responses."""

from copy import deepcopy
from dataclasses import fields
from pathlib import Path
from unittest.mock import patch

import httpx
import pytest
from pydantic import ValidationError

from app.assistant_models import Candidate, MockAdapter, SuggestionInput, checked_candidate, explain, prepare
from app.assistant_trial import main, options, trial_app
from app.service import ApiError, View
from app.source import sample_feed

EXAMPLE = Path(__file__).resolve().parents[1] / "examples" / "assistant.json"
VALID = {"reds": [2, 8, 16, 21, 24, 33], "blue": 16}


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
def data():
    return SuggestionInput.model_validate_json(EXAMPLE.read_bytes())


@pytest.fixture
def view():
    feed = sample_feed("before")
    return View(feed.read(), feed.now())


def invalid(context, raw):
    with pytest.raises(ApiError) as caught:
        checked_candidate(context, raw)
    assert caught.value.status == 502
    assert caught.value.problem.code == "INVALID_SUGGESTION"
    assert caught.value.problem.retryable


@pytest.mark.parametrize("candidate", [
    None, "01 02 03 04 05 06 + 08", {}, [VALID],
    {**VALID, "reds": [2, 8, 16, 21, 24]},
    {**VALID, "reds": [2, 8, 16, 21, 24, 25, 33]},
    {**VALID, "reds": [2, 8, 16, 16, 24, 33]},
    {**VALID, "reds": [8, 2, 16, 21, 24, 33]},
    {**VALID, "reds": [0, 8, 16, 21, 24, 33]},
    {**VALID, "reds": [2, 8, 16, 21, 24, 34]},
    {**VALID, "reds": [True, 8, 16, 21, 24, 33]},
    {**VALID, "reds": [2, "8", 16, 21, 24, 33]},
    {**VALID, "blue": False}, {**VALID, "blue": 0}, {**VALID, "blue": 17},
    {**VALID, "blue": 7.0}, {**VALID, "blue": "7"},
    {**VALID, "reds": [2, 4, 16, 21, 24, 33]},  # lost locked 08
    {**VALID, "reds": [2, 8, 11, 21, 24, 33]},  # complete lost 16
    {**VALID, "reds": [2, 8, 13, 16, 24, 33]},  # excluded 13
    {**VALID, "blue": 8}, {**VALID, "confidence": 0.99},
    Candidate.model_construct(reds=[8, 16], blue=17),
])
def test_reject_invalid_candidate_even_with_correct_statistics(view, data, candidate):
    context = prepare(view, data)
    invalid(context, {"statistics": context.frequencies().model_dump(), "candidate": candidate})


def test_no_unverified_text_or_provider_action_can_ride_alongside_a_legal_pick(view, data):
    context = prepare(view, data)
    good = {"statistics": context.frequencies().model_dump(), "candidate": VALID}
    assert checked_candidate(context, good).model_dump() == VALID
    for raw in ([], True, None, {"candidate": VALID}, {"statistics": good["statistics"]},
                {**good, "explanation": "中奖概率翻倍"}, {**good, "save": True},
                {**good, "preferences": {"red": [3]}}, {**good, "issue": "2026141"}):
        invalid(context, raw)


def test_exact_counts_required_even_if_shape_totals_and_sample_size_match(view, data):
    context = prepare(view, data)
    expected = context.frequencies().model_dump()
    assert expected["sample_size"] == 10
    for key in ("red_counts", "blue_counts"):
        counts = expected[key]
        shifted = counts[1:] + counts[:1]
        assert shifted != counts and sum(shifted) == sum(counts)
        for wrong in (shifted, counts[:-1], counts + [0], [True, *counts[1:]], [101, *counts[1:]]):
            invalid(context, {"statistics": {**expected, key: wrong}, "candidate": VALID})
    for stats in (None, context.frequencies(), {**expected, "sample_size": 9}, {**expected, "extra": []}):
        invalid(context, {"statistics": stats, "candidate": VALID})
    assert expected == context.frequencies().model_dump()


@pytest.mark.parametrize("action", ["complete", "suggest"])
def test_explicit_locks_always_win_and_an_unlocked_pick_is_optional_only_in_suggest(view, data, action):
    data.action = action
    data.draft.pick.blue = 16
    data.draft.locked.blue = 16
    context = prepare(view, data)
    good = {"statistics": context.frequencies().model_dump(), "candidate": VALID}
    assert checked_candidate(context, good).blue == 16
    invalid(context, {**good, "candidate": {**VALID, "blue": 3}})
    invalid(context, {**good, "candidate": {**VALID, "reds": [2, 5, 16, 21, 24, 33]}})
    alternative = {**good, "candidate": {**VALID, "reds": [2, 8, 11, 21, 24, 33]}}
    if action == "complete":
        invalid(context, alternative)
    else:
        assert checked_candidate(context, alternative).reds == alternative["candidate"]["reds"]


@pytest.mark.anyio
async def test_only_six_red_and_one_blue_available_and_no_mutation(view, data):
    draft = data.draft
    draft.excluded.reds = [n for n in range(1, 34) if n not in VALID["reds"]]
    draft.excluded.blues = list(range(1, 16))
    original = deepcopy(data)
    context = prepare(view, data)
    answer = await MockAdapter().generate(context)
    assert checked_candidate(context, answer).model_dump() == VALID
    assert data == original
    for key, n in (("reds", 2), ("blues", 16)):
        bad = original.model_dump()
        bad["draft"]["excluded"][key].append(n)
        bad["draft"]["excluded"][key].sort()
        with pytest.raises(ValidationError):
            SuggestionInput.model_validate(bad)


@pytest.mark.parametrize("variant", [-1, 100, True, "1", 0.5, None])
def test_variant_is_a_bounded_integer(data, variant):
    with pytest.raises(ValidationError):
        SuggestionInput.model_validate({**data.model_dump(), "variant": variant})


@pytest.mark.anyio
@pytest.mark.parametrize("action", ["complete", "suggest"])
async def test_regenerate_gives_distinct_reproducible_legal_picks_without_changing_statistics(view, data, action):
    adapter = MockAdapter()
    data.action = action
    stats = prepare(view, data).frequencies().model_dump()
    assert data.variant == 0
    answers = set()
    for variant in range(100):
        data.variant = variant
        context = prepare(view, data)
        answer = await adapter.generate(context)
        assert answer == await MockAdapter().generate(context)
        assert answer["statistics"] == stats
        candidate = checked_candidate(context, answer)
        answers.add((tuple(candidate.reds), candidate.blue))
    assert len(answers) == 100


@pytest.mark.anyio
@pytest.mark.parametrize("free_red,free_blue", [(True, True), (True, False), (False, True), (False, False)])
async def test_regenerate_cycles_only_after_exhausting_constrained_combinations(view, data, free_red, free_blue):
    available = VALID["reds"] + ([1] if free_red else [])
    data.draft.excluded.reds = [n for n in range(1, 34) if n not in available]
    data.draft.excluded.blues = list(range(1, 15 if free_blue else 16))
    expected = (5 if free_red else 1) * (2 if free_blue else 1)
    answers = []
    for variant in range(expected + 1):
        data.variant = variant
        context = prepare(view, data)
        candidate = checked_candidate(context, await MockAdapter().generate(context))
        answers.append((tuple(candidate.reds), candidate.blue))
    assert len(set(answers)) == expected
    assert answers[0] == answers[-1]


@pytest.mark.anyio
async def test_regenerate_changes_more_than_one_ball_then_can_fill_only_blue(view, data):
    data.draft = None
    adapter = MockAdapter()
    first = (await adapter.generate(prepare(view, data)))["candidate"]
    data.variant = 1
    second = (await adapter.generate(prepare(view, data)))["candidate"]
    assert len(set(first["reds"]) - set(second["reds"])) > 1
    assert first["blue"] != second["blue"]

    constrained = SuggestionInput.model_validate_json(EXAMPLE.read_bytes())
    constrained.draft.pick.reds = VALID["reds"]
    for variant in (0, 1, 99):
        constrained.variant = variant
        context = prepare(view, constrained)
        candidate = checked_candidate(context, await adapter.generate(context))
        assert candidate.reds == VALID["reds"] and candidate.blue != 8


@pytest.mark.anyio
async def test_analysis_skips_disputed_draws_and_never_accepts_a_candidate(view, data):
    data.action = "analyze"
    data.message = "私密的示例指令"
    view.history[-1].result_state = "review"
    context = prepare(view, data)
    assert context.sample_size == 9
    assert sum(context.red_counts) == 54 and sum(context.blue_counts) == 9
    assert not context.required_reds and not context.excluded_reds
    assert not {f.name for f in fields(context)}.intersection({"draft", "user_id", "history", "session", "preferences"})
    assert data.message not in repr(context) + repr(data) + explain(context)
    answer = await MockAdapter().generate(context)
    assert checked_candidate(context, answer) is None
    invalid(context, {**answer, "candidate": VALID})


@pytest.mark.parametrize("args", [
    ["--host", "0.0.0.0"], ["--port", "0"], ["--en"], ["--scenario", "external"],
    ["--max-concurrency", "0"], ["--max-concurrency", "5"], ["--timeout-seconds", "nan"],
    ["--timeout-seconds", "0"], ["--timeout-seconds", "11"],
])
def test_trial_rejects_unsupported_startup_settings(args):
    with pytest.raises(SystemExit) as exc:
        options(args)
    assert exc.value.code == 2


def test_trial_binds_only_loopback_and_does_not_log_request_urls():
    with patch("sys.argv", ["assistant_trial", "--port", "8123"]), patch("app.assistant_trial.uvicorn.run") as run:
        main()
    assert run.call_args.kwargs == {"host": "127.0.0.1", "port": 8123, "access_log": False,
                                    "proxy_headers": False, "log_level": "warning"}


@pytest.mark.anyio
async def test_documented_sample_is_explicitly_enabled_only_and_never_uses_account_storage(data):
    for flags, status in (([], 503), (["--enable"], 200), (["--enable", "--scenario", "miscount"], 502)):
        app = trial_app(options(flags))
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1:8011/api/v1/"
        ) as http:
            assert (await http.get("assistant/quota")).status_code == 200
            response = await http.post("assistant/suggest", json=data.model_dump(),
                                       headers={"Idempotency-Key": "0e69bc92-bc66-4c81-8d65-f3abe0132157"})
            assert response.status_code == status
            assert (await http.get("session")).status_code == 404
            if status == 200:
                assert response.json()["candidate"] == {"reds": [8, 16, 18, 23, 28, 33], "blue": 1}
