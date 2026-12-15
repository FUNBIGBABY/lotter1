"""L05 aggregate disclosure, arithmetic and answer checks. All external I/O is replaced."""

import json
from dataclasses import replace
from datetime import datetime, timezone
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from pydantic import ValidationError

from app.assistant_models import PreviousReply, SuggestionInput, SuggestionResult, checked_candidate, prepare
from app.assistant_provider import _encode, _request
from app.assistant_trial import options, trial_app
from app.conversation_models import ConversationInput
from app.conversation_store import ConversationStore, read_turn
from app.deepseek_budget import DeepSeekBudget
from app.deepseek_transport import ANALYSIS_PROMPT, QUESTION_PROMPT, _prepare
from app.service import ApiError, View
from app.source import sample_feed
from tests.test_assistant_followups import follow, provider_input
from tests.test_assistant_metering import QUOTA, body, error, guest, send
from tests.test_assistant_questions import ASK, PICK, response
from tests.test_deepseek_trial import LIVE, ORIGIN, anyio_backend, offline

ADVANCED = ASK | dict(analysis_consent=True, message="请分析最近十期的和值、跨度和重号，给我一注参考。")
EXPECTED = dict(sum=[54, 138, 96.6], span=[17, 30, 25.3], odd_even=[28, 32], small_large=[31, 29],
                zones=[22, 21, 17], consecutive=5, repeat=[6, 9], skipped=0, gaps=0)


def history():
    feed = sample_feed("before")
    return View(feed.read(), feed.now())


def context():
    return prepare(history(), SuggestionInput.model_validate(ADVANCED))


def check(ctx, answer, pick=None):
    return checked_candidate(ctx, dict(answer=answer, candidate=pick, statistics=ctx.frequencies().model_dump()))


@pytest.mark.parametrize("overrides", [
    dict(analysis_consent=False), dict(analysis_consent=1), dict(analysis_consent="true"),
    dict(question_consent=None), dict(provider_consent=None), dict(message=""),
    dict(action="suggest", question_consent=None, message=""),
    dict(action="analyze", question_consent=None, message="", draft=None),
    dict(message="", provider_consent=None, question_consent=None),
    dict(analysis=EXPECTED), dict(analysis_consent=None, analysis=EXPECTED),
])
def test_only_explicit_ask_can_authorize_server_computed_aggregates(overrides):
    with pytest.raises(ValidationError):
        SuggestionInput.model_validate(ADVANCED | overrides)


def test_verified_aggregates_are_opt_in_and_have_no_issue_ids_or_raw_draws():
    ctx = context()
    assert ctx.analysis.model_dump(mode="json") == EXPECTED
    previous = prepare(history(), SuggestionInput.model_validate(ASK))
    for request, prompt in ((previous, QUESTION_PROMPT), (ctx, ANALYSIS_PROMPT)):
        wire = _request(request)
        recovered, actual = _prepare(wire, 512)
        assert recovered == request
        system, user = json.loads(actual)["messages"]
        assert system == {"role": "system", "content": prompt}
        assert user["content"] == wire.decode()
        assert json.loads(wire).get("analysis") == (EXPECTED if request is ctx else None)
        for hidden in ("consent", "issue", "draw_date", "2026132", "2026141", "2026142", "token"):
            assert hidden not in user["content"]
        assert len(wire) <= 1536 and len(actual) <= 3072
        assert len(wire) + len(prompt.encode()) <= 1984


def test_rounding_and_adjacent_pairs_never_jump_over_unverified_draws_or_unknown_links():
    view = history()
    rows = view.select(ASK["from_issue"], ASK["to_issue"], 1)
    for row in rows:
        row.reds = [1, 3, 5, 7, 9, 11]
    # 144 + 1 across four rows, mean 36.25 rounds up to 36.3.
    rows[1].reds[-1] = 12
    rows[0].gap_before = True  # the left edge of the selected range cannot be a gap
    rows[2].result_state = "review"
    rows[4].previous_code = None
    rows[5].result_state = "pending"
    request = SuggestionInput.model_validate(ADVANCED | dict(to_issue=rows[5].code))
    ctx = prepare(view, request)
    assert ctx.sample_size == 4
    assert ctx.analysis.model_dump(mode="json") == dict(
        sum=[36, 37, 36.3], span=[10, 11, 10.3], odd_even=[23, 1], small_large=[24, 0],
        zones=[23, 1, 0], consecutive=0, repeat=[1, 1], skipped=2, gaps=1)
    assert _prepare(_request(ctx), 512)[0] == ctx
    for row in rows:
        row.result_state = "review"
    with pytest.raises(ApiError, match="NO_VERIFIED_DRAWS"):
        prepare(view, request)


def test_unavailable_repeat_counts_must_not_be_reported_as_zero():
    ctx = prepare(history(), SuggestionInput.model_validate(ADVANCED | dict(from_issue=ASK["to_issue"])))
    assert ctx.analysis.repeat == (0, 0)
    assert check(ctx, "只有一期核实结果，重号没有可比期对。") is None
    for text in ("重号0次", "重号出现1对", "有0期含重号", "重号0/0"):
        with pytest.raises(ApiError, match="INVALID_SUGGESTION"):
            check(ctx, text)


@pytest.mark.parametrize("altered", [
    dict(sum=[54, 138, 96.5]), dict(span=[1, 18, 13.5]), dict(odd_even=[27, 33]), dict(small_large=[29, 31]),
    dict(zones=[22, 22, 16]), dict(consecutive=11), dict(consecutive=True), dict(repeat=[7, 8]),
    dict(repeat=[7, 5]), dict(gaps=-1), dict(skipped=91), dict(raw_draws=[]),
])
def test_transport_rejects_unknown_fields_and_inconsistent_values_before_reserving(altered):
    request = json.loads(_request(context()))
    request["analysis"].update(altered)
    with pytest.raises(ValueError):
        _prepare(_encode(request), 512)


@pytest.mark.parametrize("answer", [
    "本次样本为十期，红球平均和值 96.6，平均跨度为25.3。",
    "和值范围54至138，跨度17~30。和值的最大值为138，最小跨度为17。",
    "奇偶比28:32，小大比31:29，三区比22:21:17。",
    "红球大小比29∶31，偶奇比32比28，连号出现五期，重号6/9。",
    "可比较的相邻期对数为9对，其中6对有重号。近十期有连号5期。",
    "近10期红球02开出5次。有5期出现连号，6对出现重号。",
    "不能判断当前遗漏，历史不代表未来概率。",
])
def test_correct_claims_survive(answer):
    assert check(context(), answer) is None


@pytest.mark.parametrize("answer", [
    "本次样本只有九期。", "红球平均和值为96.7。", "平均红球跨度为26。",
    "最大和值是139。", "跨度均值 24.2。", "和值范围为54至137。", "跨度17~28。",
    "连号出现了6期。", "3期含连号。", "重号5/9。", "重号6/10。", "8对有重号。",
    "可比期对数为10对。", "跨度最低值为16。", "红球奇偶比29：31。", "小大比29:31。",
    "红球大小比为31比29。", "三区分布22/22/16。", "红球03遗漏7期。",
    "这注和值为22。", "这注跨度为6。", "候选奇偶比4:2。",
    "近20期平均和值为96.6。", "近十期奇偶比3:3。", "本次跳过1期。", "历史有断档两处。",
])
def test_wrong_values_reject_the_whole_response_including_any_valid_candidate(answer):
    with pytest.raises(ApiError, match="INVALID_SUGGESTION"):
        check(context(), answer, PICK)


def test_candidate_shape_is_not_the_historical_distribution():
    result = check(context(), "这注和值为21，候选跨度为5，奇偶比3:3，小大比6:0，三区比6:0:0。", PICK)
    assert result.model_dump() == PICK


@pytest.mark.parametrize("valid,wrong", [
    ("红球频次最高为02（5次），01和10（各3次）。", "红球频次最高为02（5次），27和10（各3次）。"),
    ("红球01(3次)、03和04(各1次)。", "红球01(4次)、03和04(各1次)。"),
    ("红球出现最多的是02（5次）。", "红球出现最多的是27（4次）。"),
    ("红球频次最高为5次。", "红球频次最高为4次。"),
    ("红球01和10各3次，其余如03/04/05等1次。", "红球01和10各3次，其余如03/07/05等1次。"),
    ("红球07／09／11均出现两次。", "红球07／10／11均出现两次。"),
    ("蓝球04、06未出，02、03各2次。", "蓝球01、06未出，02、03各2次。"),
    ("蓝球04、06未出，02、03各2次。", "蓝球04、06未出，01、03各2次。"),
    ("蓝球04和06均未开出。", "蓝球04和07均未开出。"),
    ("蓝球02、03并列最高。", "蓝球01、03并列最高。"),
    ("红球25/26出现次数最低。", "红球25/27出现次数最低。"),
    ("红球02（五次），蓝球02（两次）。", "红球02（五次），蓝球02（五次）。"),
    ("红球02（5次）最高。", "红球27（4次）最高。"),
    ("红球02(5次)、01和10(各3次)，其余如03/04/05等1次。", "红球02(5次)、01和10(各3次)，其余如03/09/05等1次。"),
])
def test_live_group_claims_check_each_ball_and_its_colour(valid, wrong):
    ctx = context()
    assert check(ctx, valid) is None
    with pytest.raises(ApiError, match="INVALID_SUGGESTION"):
        check(ctx, wrong, PICK)


def test_richer_checks_do_not_change_unextended_requests_or_history():
    plain = prepare(history(), SuggestionInput.model_validate(ASK))
    assert check(plain, "红球01和02各3次。") is None


@pytest.mark.parametrize("answer", [
    "红球和值最高为138，跨度最高为30。",
    "红球和值96（2次）只是一个举例，不能预测未来。",
    "红球的核对时间21:15（1次）。",
    "红球奇偶比为28:32，大小比29:31，三区分布22/21/17。",
    "红球有连号5期，重号6/9，历史频次不能预测未来。",
])
def test_shape_ratio_and_time_are_not_ball_groups(answer):
    assert check(context(), answer) is None


def test_followup_checks_quoted_ticket_against_its_own_numbers_and_keeps_current_window_separate():
    previous = PreviousReply(answer="按分区选择。", candidate=PICK)
    ctx = replace(context(), previous=previous)
    assert check(ctx, "上一注红球和值为21，跨度5，奇偶比3:3。最近10期奇偶比28:32。") is None
    changed = dict(reds=[1, 2, 4, 5, 6, 8], blue=7)
    assert check(ctx, "上一注和值为21，调整后和值为26，奇偶比2:4。", changed).model_dump() == changed
    for answer in ("上一注和值为26。", "上一注奇偶比2:4。", "这注跨度为5。"):
        with pytest.raises(ApiError, match="INVALID_SUGGESTION"):
            check(ctx, answer, changed)


@pytest.mark.anyio
async def test_oversize_extended_message_declines_before_any_external_reservation(offline):
    app = trial_app(options(LIVE))
    async with app.router.lifespan_context(app), guest(app) as http:
        http.headers["Origin"] = ORIGIN
        quota = body(await http.get(QUOTA))["remaining"]
        error(await send(http, **(ADVANCED | dict(message="🟠" * 256))), 422, "INPUT_LIMIT")
        assert body(await http.get(QUOTA))["remaining"] == quota
    assert not DeepSeekBudget().snapshot()["attempts"]
    offline.assert_not_called()


def test_archive_never_saves_or_restores_approval_or_original_prompt():
    user = uuid4()
    data = ConversationInput.model_validate(dict(mode="ordinary", conversation_id=None, base_version=0,
                                                 suggestion=ADVANCED))
    result = SuggestionResult(
        request_id=uuid4(), source="snapshot", generation=1, issue=ASK["issue"],
        from_issue=ASK["from_issue"], to_issue=ASK["to_issue"], draft_version=3, action="ask",
        simulated=False, statistics=context().frequencies(), candidate=None, explanation="跨度均值为25.3。",
    )
    store = MagicMock()
    conn = store._transaction.return_value.__enter__.return_value
    conn.execute.return_value.fetchone.side_effect = [(uuid4(), "第1期", 1, datetime.now(timezone.utc)), (1, True)]
    ConversationStore(store, user).append(data, result, lambda: None)
    raw = conn.execute.call_args.args[1][-1]
    assert "consent" not in raw and ADVANCED["message"] not in raw and "analysis" not in raw
    turn = read_turn((1, "user", "自然语言提问", ASK["issue"]), (2, "assistant", result.explanation, ASK["issue"], raw), 1)
    assert not turn.suggestion.analysis_consent and turn.suggestion.message == ""


@pytest.mark.anyio
async def test_multi_turn_recomputes_for_new_window_and_counts_invalid_attempt_once(offline):
    request = ADVANCED | dict(context_id=str(uuid4()))
    first = "本次平均和值为96.6。"
    title = "换成最近三期，平均和值呢？"
    smaller = dict(from_issue="2026139", message=title)
    current = prepare(history(), SuggestionInput.model_validate(request | smaller))
    assert current.sample_size == 3 and current.analysis != context().analysis
    offline.side_effect = [response(None, first), response(None, "平均和值为1。"),
                           response(None, f"平均和值为{current.analysis.sum[2]}。")]
    app = trial_app(options(LIVE))
    async with app.router.lifespan_context(app), guest(app) as http:
        http.headers["Origin"] = ORIGIN
        await http.get(QUOTA)
        ref = body(await send(http, **request))["reference"]
        change = follow(request, ref, **smaller)
        error(await send(http, **change), 502, "INVALID_SUGGESTION")
        assert body(await send(http, **change))["statistics"]["sample_size"] == 3
        assert body(await http.get(QUOTA))["remaining"] == 1
    again = provider_input(offline, 2)
    assert again["previous"] == {"answer": first, "candidate": None}
    assert again["analysis"] == current.analysis.model_dump(mode="json")
    assert ref["token"] not in str(again) and request["message"] not in str(again)
    ledger = DeepSeekBudget().snapshot()
    assert offline.call_count == ledger["attempts"] == 3 and ledger["failed"] == 1
