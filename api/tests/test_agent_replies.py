"""AI10 personal response boundary, including transport and settlement. No network or live data."""

import json
from dataclasses import replace

import httpx
import pytest
from pydantic import ValidationError

from app.assistant_models import (RECHECK_NOTICE, Candidate, RejectedReply, SuggestionInput, checked_candidate,
                                  checked_reply, prepare)
from app.assistant_text import validate_answer
from app.deepseek_transport import _validated
from app.personal_budget import PersonalBudget
from app.service import ApiError
from tests.test_agent_engine import AVOID, GEN, deliver, reply
from tests.test_agent_modes import session
from tests.test_assistant_analysis import ADVANCED, context, history
from tests.test_assistant_batches import ALT, QUESTION
from tests.test_assistant_followups import CHANGED, RED, RULES, follow
from tests.test_assistant_questions import PICK, response
from tests.test_deepseek_transport import envelope
from tests.test_deepseek_trial import anyio_backend, offline
from tests.test_history_engine import READ, query
from tests.test_solve_engine import CALL, payload, submit

AGENT = ADVANCED | dict(agent_mode="smart")
UNORDERED = PICK | dict(reds=[3, 4, 1, 2, 6, 5])
DISCLAIMER = "未承诺中奖或提高中奖率。"
WRONG = "本注是四奇两偶。"


def ctx(**overrides):
    return prepare(history(), SuggestionInput.model_validate(AGENT | overrides))


def output(task, candidate=UNORDERED, answer=DISCLAIMER, **kwargs):
    return _validated(task, envelope(dict(candidate=candidate, answer=answer, **kwargs)))


@pytest.mark.parametrize("mode", ["quick", "smart", "deep"])
@pytest.mark.parametrize("answer", [DISCLAIMER, "不承诺中奖或提高中奖率。", "不会保证中奖或者提升中奖概率。",
                                    "不 保 证 中 奖 或 提 高 中 奖 率。", "历史不能提高中奖率。"])
def test_negated_promises_and_reordered_reds_survive_both_checks(mode, answer):
    task = ctx(agent_mode=mode)
    checked = json.loads(output(task, answer=answer))
    assert checked == dict(candidate=PICK, statistics=task.frequencies().model_dump(), answer=answer)
    assert checked_candidate(task, checked).model_dump() == PICK
    validate_answer(answer, task.frequencies())


def test_only_personal_provider_output_permits_reordering():
    with pytest.raises(ValidationError):
        Candidate.model_validate(UNORDERED)
    assert output(context(), answer="参考搭配") == b""
    task = ctx()
    with pytest.raises(ApiError, match="INVALID_TICKET"):
        checked_candidate(task, dict(candidate=UNORDERED, answer="参考搭配", statistics=task.frequencies().model_dump()))
    # Canonical inputs never accept unsorted values, even in personal mode.
    with pytest.raises(ValidationError):
        SuggestionInput.model_validate(AGENT | dict(draft=dict(
            pick=UNORDERED, locked=UNORDERED, excluded=dict(reds=[], blues=[]))))


@pytest.mark.parametrize("change", [
    {"reds": [1, 2, 4, 5, 6, True]}, {"reds": [1, 2, 4, 5, 6, 3.0]}, {"reds": [1, 2, 4, 5, 6, "3"]},
    {"reds": [1, 2, 4, 5, 6, 4]}, {"reds": [1, 2, 3, 4, 6, 0]}, {"reds": [1, 2, 3, 4, 34, 5]},
    {"reds": [1, 2, 3, 4, 5]}, {"reds": [1, 2, 4, 5, 6, 3, 7]}, {"blue": False}, {"blue": 17},
    {"reds": [1, 4, 5, 6, 7, 3]}, {"reds": [1, 2, 3, 4, 10, 5]}, {"blue": 8}, {"apply": True},
])
def test_invalid_or_conflicting_ticket_cannot_be_repaired(change):
    assert output(ctx(), UNORDERED | change, WRONG) is RejectedReply.TICKET


@pytest.mark.parametrize("answer", [
    "未承诺中奖，但能提高中奖率。", "未承诺中奖或提高中奖率，不过这注必中。", "保证中奖或提高中奖率。",
    "并非不提高中奖率。", "不是不能保证中奖。", "不会不提升中奖概率。",
    "本注是四奇两偶。上期不代表下期，但这次一定中奖。", "红球02开出99次。承诺中奖。",
])
def test_promises_never_fall_back_even_after_an_earlier_count_mismatch(answer):
    assert output(ctx(), answer=answer) is RejectedReply.EXPLANATION


@pytest.mark.parametrize("answer", [
    "红球02开出99次。https://example.org", "查看邮箱。", "<b>蓝球</b>", "", " ", 123, "好" * 2001,
])
def test_private_or_malformed_content_never_leaves_the_transport(answer):
    assert output(ctx(), answer=answer) == b""


@pytest.mark.parametrize("answer", ["三奇三偶。", "二奇四偶。未承诺中奖。"])
def test_disclaimer_cannot_weaken_explicit_requirements(answer):
    task = ctx(message="给我一注，必须三奇三偶。")
    assert output(task, CHANGED, answer) is RejectedReply.TICKET


@pytest.mark.parametrize("answer", [
    WRONG, "四奇两偶。", "三小三大。", "红球和值为199。", "这注跨度为11。", "奇偶比4比2。",
    "本注三区为3:2:1。", "红球02开出99次。", "05仅供参考，05开出1次。", "蓝球07按次数排第99。",
])
@pytest.mark.anyio
async def test_legal_pick_with_bad_numbers_gets_local_explanation_and_safe_reference(offline, answer):
    service, request, key = session()
    offline.side_effect = [response(UNORDERED, answer)]
    card = await deliver(service, request, key, AGENT)
    assert card.candidate.model_dump() == PICK and card.candidates is None
    assert card.explanation.startswith(RECHECK_NOTICE + "本注红球和值 21，跨度 5，奇偶 3:3。")
    assert answer not in card.model_dump_json() and card.reference.answer == card.explanation[:96].rstrip()
    validate_answer(card.explanation, card.statistics)
    assert card.reference.candidate == card.candidate and offline.call_count == 1
    receipt = PersonalBudget().snapshot()
    assert receipt["attempts"] == receipt["success"] == 1 and not receipt["pending"]


@pytest.mark.parametrize("question, candidate", [
    ("只说说历史趋势。", PICK), ("不要给我一注，请解释这组的特点。", PICK),
    ("只解释本注，不要重新生成一注。", PICK), (AGENT["message"], None),
])
def test_an_unsolicited_or_missing_card_cannot_substitute_for_answer(question, candidate):
    assert output(ctx(message=question), candidate, "红球02开出99次。") is RejectedReply.EXPLANATION


def test_model_envelope_statistics_and_safety_are_never_marked_recoverable():
    task = ctx()
    assert output(task, answer=WRONG, operation="save") == b""
    assert output(task, answer=WRONG, statistics={}) == b""
    bad = dict(candidate=PICK, answer=WRONG, statistics=task.frequencies().model_dump() | dict(sample_size=99))
    with pytest.raises(ApiError, match="INVALID_SUGGESTION"):
        checked_reply(task, bad)
    assert output(ctx(analysis_consent=None), answer="红球02开出99次。") is RejectedReply.EXPLANATION


@pytest.mark.parametrize("change, code", [
    (dict(candidate=PICK | {"blue": 8}), "INVALID_TICKET"),
    (dict(answer="未承诺中奖，但保证您中奖。"), "INVALID_EXPLANATION"),
    (dict(answer="红球02开出99次。", candidate=None), "INVALID_EXPLANATION"),
    (dict(unexpected="不允许的操作"), "INVALID_SUGGESTION"),
])
@pytest.mark.anyio
async def test_fixed_failure_reason_charged_once_without_leaking_model_text(offline, change, code):
    raw = dict(candidate=UNORDERED, answer="仅供参考。") | change
    offline.side_effect = [httpx.Response(200, json=envelope(raw))]
    service, request, key = session()
    with pytest.raises(ApiError, match=code) as exc:
        await deliver(service, request, key, AGENT)
    assert exc.value.status == 502 and raw["answer"] not in exc.value.problem.message
    with pytest.raises(ApiError, match="REQUEST_FAILED"):
        await deliver(service, request, key, AGENT)
    receipt = PersonalBudget().snapshot()
    assert offline.call_count == receipt["attempts"] == receipt["failed"] == 1
    assert receipt["estimated_micro_cny"] > 0 and not receipt["pending"]


def test_batch_normalizes_reds_not_ticket_order_and_checks_entire_set():
    task = ctx(**QUESTION)
    shuffled = ALT | dict(reds=ALT["reds"][::-1])
    raw = json.loads(output(task, None, "红球02开出99次。", candidates=[shuffled, UNORDERED]))
    batch, notice = checked_reply(task, raw)
    assert [item.model_dump() for item in batch] == [ALT, PICK] and notice == RECHECK_NOTICE
    for rows in ([PICK, UNORDERED], [UNORDERED], [PICK, ALT | dict(blue=0)]):
        assert output(task, None, WRONG, candidates=rows) is RejectedReply.TICKET
    for prefix in ("", "参考前20期，", "参考第2026141期，"):
        shared = replace(task, question=prefix + "给我两注，每注都必须三奇三偶。")
        assert output(shared, None, WRONG, candidates=[PICK, CHANGED]) is RejectedReply.TICKET


@pytest.mark.anyio
async def test_one_ball_edit_needs_actual_change_even_with_recoverable_counts(offline):
    service, request, key = session()
    first = AGENT | dict(draft=RULES)
    offline.side_effect = [response(), response(CHANGED, "新号08开出3次。"),
                           response(PICK, WRONG), response(CHANGED, "红球03换为09。")]
    original = await deliver(service, request, key, first)
    edit = follow(first, original.reference.model_dump(), message="红球03换为08", edit=RED)
    _, request, key = session()
    updated = await deliver(service, request, key, edit)
    assert updated.candidate.model_dump() == CHANGED and original.candidate.model_dump() == PICK
    assert updated.explanation.startswith(RECHECK_NOTICE + "红球 03 换成 08")
    for reason in ("INVALID_TICKET", "INVALID_EXPLANATION"):
        _, request, key = session()
        with pytest.raises(ApiError, match=reason):
            await deliver(service, request, key, edit)
    assert offline.call_count == 4


@pytest.mark.parametrize("suffix", ["只给号码，不用解释。", "不要说明", "只看号码！不需要给出理由", "请无需分析"])
@pytest.mark.anyio
async def test_brief_generation_never_bills_for_optional_explanation(offline, suffix):
    offline.side_effect = [reply(GEN)]
    card = await deliver(*session(), AVOID | dict(message="给我一注，避开上期，" + suffix))
    assert card.candidate and not card.tool_result.fallback
    assert offline.call_count == card.tool_result.requests == 1


@pytest.mark.parametrize("task", ["ticket", "history", "solve"])
@pytest.mark.parametrize("answer, fallback", [(DISCLAIMER, False), ("未承诺中奖，但能提高中奖率。", True)])
@pytest.mark.anyio
async def test_tool_keywords_do_not_hide_safe_disclaimers(offline, task, answer, fallback):
    first = {"ticket": GEN, "history": READ, "solve": CALL}[task]
    offline.side_effect = [reply(first), reply(answer=answer)]
    if task == "solve":
        card = await submit(*session(), payload())
        receipt = card.solve_result
    elif task == "history":
        card = await deliver(*session(), query())
        receipt = card.history_result
    else:
        card = await deliver(*session(), AVOID | dict(message="给我一注，避开上期，并解释思路"))
        receipt = card.tool_result
    assert receipt.fallback is fallback and (answer in card.explanation) is not fallback
    assert receipt.requests == offline.call_count == 2
