"""AI07 scoped history transport, ledger and delivery. No external calls."""

import json
from dataclasses import replace

import httpx
import pytest
from pydantic import ValidationError

from app.assistant_models import SuggestionInput, SuggestionResult
from app.personal_budget import PersonalBudget
from app.service import ApiError
from tests.test_agent_engine import AVOID, GEN, deliver, reply
from tests.test_agent_modes import session
from tests.test_assistant_analysis import history
from tests.test_deepseek_trial import anyio_backend, offline


def query(metric="frequency", color="blue", number=None, compare=True):
    rows = history().history
    baseline = dict(from_issue=rows[-10].code, to_issue=rows[-6].code) if compare else None
    return AVOID | dict(tool_task=None, message="那蓝球呢？" if compare else "请分析开奖数据",
                        from_issue=rows[-5].code, to_issue=rows[-1].code,
                        history_query=dict(metric=metric, color=color, number=number, baseline=baseline))


READ = ("read", "compare_periods", dict(metric="frequency", color="blue"))
ANSWER = "各段要按已核实的样本量折算，不能仅看出现次数，也不能预测下一期。"


@pytest.mark.anyio
@pytest.mark.parametrize("mode,total", [("quick", 1), ("smart", 2), ("deep", 2)])
async def test_history_tool_scope_and_replay(offline, mode, total):
    service, request, key = session()
    offline.side_effect = [reply(READ), reply(answer=ANSWER)]
    data = query() | dict(agent_mode=mode)
    card = await deliver(service, request, key, data)
    result = card.history_result
    assert card.candidate is card.candidates is card.plan is card.reference is card.tool_result is None
    assert result.tools == ["compare_periods"] and result.requests == total == offline.call_count
    assert result.fallback == (total == 1) and (ANSWER in card.explanation) == (total == 2)
    assert result.baseline.verified == result.recent.verified == 5
    assert result.recent.from_issue in card.explanation and result.baseline.to_issue in card.explanation
    assert PersonalBudget().snapshot()["attempts"] == total
    first = json.loads(offline.call_args_list[0].args[0].content)
    assert [t["function"]["name"] for t in first["tools"]] == ["compare_periods"]
    assert key not in str(first)
    assert json.loads(first["messages"][1]["content"]) == dict(
        question=data["message"], **data["history_query"], recent={k: data[k] for k in ("from_issue", "to_issue")})
    if total == 2:
        second = json.loads(offline.call_args.args[0].content)
        assert "tools" not in second and second["messages"][:2] == first["messages"]
        assert ("reasoning_content" in second["messages"][2]) == (mode == "deep")
        output = json.loads(second["messages"][3]["content"])
        for part in ("recent", "baseline"):
            window = output[part]
            assert set(window) == {"from_issue", "to_issue", "verified", "skipped", "gaps", "blue_counts"}
            assert sum(window["blue_counts"]) == window["verified"] == 5
    assert all(word not in card.model_dump_json() for word in ("private-reasoning", "那蓝球呢", "tool_calls"))
    with pytest.raises(ApiError, match="REQUEST_COMPLETED"):
        await deliver(service, request, key, data)
    assert offline.call_count == total


@pytest.mark.anyio
@pytest.mark.parametrize("bad", [
    reply(GEN), reply(answer="请直接使用我的统计"), reply(READ, READ),
    reply(("read", "compare_periods", READ[2] | dict(number=1))),
    reply(("read", "compare_periods", READ[2] | dict(from_issue="2026010"))),
    reply(("read", "compare_periods", READ[2] | dict(color="red"))),
    reply(("read", "get_draws", {})),
])
async def test_invalid_read_withholds_card_and_does_not_retry(offline, bad):
    offline.side_effect = [bad]
    with pytest.raises(ApiError, match="TOOL_UNAVAILABLE"):
        await deliver(*session(), query())
    assert offline.call_count == PersonalBudget().snapshot()["attempts"] == 1


@pytest.mark.anyio
@pytest.mark.parametrize("bad", [
    reply(READ), reply(answer="红球 19 会开出"), reply(answer="本期蓝球频率明显上升"),
    reply(answer="必出"), reply(answer=ANSWER, extra={"candidate": None}), httpx.ReadTimeout("unknown"),
    reply(answer="红球八从未开出。"), reply(answer="红球壹拾贰位列榜首。"),
    reply(answer="本次未出现任何重号。"), reply(answer="红球三十三和蓝球七是未来首选。"),
    reply(answer="两段已核实期数并不相同，须先按各自期数折算出率再对比。"),
    reply(answer="主段和基准段样本量不同，需折算出现率。"),
])
async def test_bad_optional_comment_keeps_verified_facts(offline, bad):
    offline.side_effect = [reply(READ), bad]
    card = await deliver(*session(), query())
    assert card.history_result.requests == offline.call_count == 2 and card.history_result.fallback
    assert "蓝球" in card.explanation and "必出" not in card.explanation
    assert PersonalBudget().snapshot()["held_micro_cny"] == (32768 if isinstance(bad, Exception) else 0)


@pytest.mark.anyio
async def test_conditional_sample_size_advice_is_not_a_claim(offline):
    note = "各段已核实期数不等时，直接比出现次数会失真。"
    offline.side_effect = [reply(READ), reply(answer=note)]
    card = await deliver(*session(), query())
    assert not card.history_result.fallback and note in card.explanation


@pytest.mark.anyio
async def test_second_step_requires_funds(offline):
    service, request, key = session()
    service.runtime.deepseek_budget.day_limit = 32768
    offline.side_effect = [reply(READ)]
    card = await deliver(service, request, key, query())
    assert card.history_result.requests == offline.call_count == 1 and card.history_result.fallback


@pytest.mark.anyio
@pytest.mark.parametrize("switch", ["version", "draws", "stop"])
async def test_check_scope_after_read(offline, switch):
    view = history()
    service, request, key = session()

    def changed(_):
        if switch == "draws":
            view.generation += 1
        return reply(READ)

    def guard():
        if offline.call_count and switch == "version":
            raise ApiError(409, "VERSION_CONFLICT", "会话已变化")

    request.state.stop_requested = lambda: offline.call_count and switch == "stop"
    offline.side_effect = changed
    with pytest.raises(ApiError, match="VERSION_CONFLICT|STALE_GENERATION|REQUEST_STOPPED"):
        await deliver(replace(service, load=lambda: (view, False)), request, key, query(), before_generate=guard)
    assert offline.call_count == 1


@pytest.mark.parametrize("change", [
    dict(analysis_consent=None), dict(question_consent=None), dict(provider_consent=None),
    dict(agent_mode=None), dict(count=2), dict(tool_task="generate_ticket"),
    dict(draft=AVOID["draft"] | dict(excluded=dict(reds=[1], blues=[]))),
])
def test_history_consent_is_exclusive(change):
    with pytest.raises(ValidationError):
        SuggestionInput.model_validate(query() | change)


@pytest.mark.anyio
async def test_single_number_and_reject_tampered_snapshot(offline):
    data = query("omission", "red", 8, False)
    offline.side_effect = [reply(("read", "get_statistics", dict(metric="omission", color="red", number=8))),
                           reply(answer="遇到断档应停止倒数。")]
    card = await deliver(*session(), data)
    second = json.loads(offline.call_args.args[0].content)
    window = json.loads(second["messages"][-1]["content"])["recent"]
    assert window["red_omissions"] == card.history_result.recent.red_omissions[7]
    assert set(window) == {"from_issue", "to_issue", "verified", "skipped", "gaps", "suffix", "red_omissions"}
    assert not card.history_result.fallback and "08" in card.explanation
    for bad in (dict(from_issue=history().history[-6].code), dict(simulated=True),
                dict(candidate=dict(reds=list(range(1, 7)), blue=2))):
        with pytest.raises(ValidationError):
            SuggestionResult.model_validate(card.model_dump() | bad)
