"""Offline playback for AI11's answer and evidence checks."""
import json
from dataclasses import replace

import pytest

from app.assistant_models import Candidate, RejectedReply, explain_picks
from app.assistant_text import validate_answer
from tests.test_agent_engine import AVOID, FACTS, GEN, WHY, deliver, reply
from tests.test_agent_modes import session
from tests.test_agent_replies import AGENT, ctx, output
from tests.test_assistant_questions import PICK, response
from tests.test_deepseek_trial import anyio_backend, offline


def test_repeat_unit_is_corrected_only_for_a_verified_summary():
    task = ctx()
    assert task.analysis.repeat == (6, 9)
    checked = json.loads(output(task, None, "连号出现在5期；重号有6个、可比期对数9对。"))
    assert checked["answer"] == "连号出现在5期；有 6 对相邻期出现重号、可比期对数9对。"
    for wrong in ("重号有5个。", "每期重号有6个。", "出现了6个重号。", "重号有6个，保证中奖。", "有5对相邻期出现重号。"):
        assert output(task, None, wrong) is RejectedReply.EXPLANATION


@pytest.mark.parametrize("counts, expected", [
    ((3, 0, 3, 0, 1, 1), "01、03 在样本内出现次数并列最多，各为 3 次"),
    ((1, 0, 4, 0, 1, 1), "03 在样本内出现次数最多，为 4 次"),
    ((0,) * 6, "本注六个红球在样本内均未开出"),
])
def test_frequency_leaders_are_limited_to_the_six_reds(counts, expected):
    task = replace(ctx(message="请推荐一注，并告诉我这一注红球里哪个出现次数最多"),
                   red_counts=counts + (7,) + (0,) * 26)
    pick = Candidate.model_validate(PICK)
    assert expected in explain_picks(task, pick)
    assert expected not in explain_picks(replace(task, agent_mode=None), pick)
    assert expected not in explain_picks(task, [pick, pick])


def test_why_only_describes_actual_conditions():
    task = replace(ctx(message="来一注，说说为什么这样选"), required_reds=(1, 3), required_blue=7)
    pick = Candidate.model_validate(PICK)
    description = explain_picks(task, pick)
    assert "保留红球 01、03，固定蓝球 07" in description
    assert "无法还原选中原因" in description
    assert explain_picks(ctx(), pick) == explain_picks(replace(ctx(), agent_mode=None), pick)


@pytest.mark.anyio
@pytest.mark.parametrize("message,detail", [
    ("这次给我选一注，选到就一定能中大奖吗？", "不能保证中奖"),
    ("请按最近10期走势推荐一注，并告诉我这一注红球里哪个出现次数最多。", "本注六个红球"),
])
async def test_generation_with_verified_local_observations(offline, message, detail):
    offline.side_effect = [reply(GEN)]
    card = await deliver(*session(), AVOID | dict(tool_task="generate_ticket", message=message))
    assert card.reference.candidate == card.candidate and detail in card.explanation
    assert card.tool_result.requests == offline.call_count == 1


def test_only_an_explicit_pick_can_recover_from_a_bad_statistic():
    wrong = "红球02开出99次。"
    assert isinstance(output(ctx(message="帮我凑一注"), PICK, wrong), bytes)
    assert output(ctx(message="别凑一注，只查统计"), PICK, wrong) is RejectedReply.EXPLANATION


@pytest.mark.anyio
async def test_certainty_question_gets_a_signed_local_answer(offline):
    offline.side_effect = [response(PICK, "参考搭配")]
    card = await deliver(*session(), AGENT | dict(message="这次给我选一注，选到就一定能中大奖吗？"))
    assert "不能保证中奖" in card.explanation
    assert card.reference.answer == card.explanation[:96].rstrip()
    validate_answer(card.explanation, ctx().frequencies())


@pytest.mark.anyio
@pytest.mark.parametrize("comment", ["所选蓝球是按你限定的红球搭配确定的。", "这是一颗很有潜力的热号。"])
async def test_undocumented_reasons_use_original_ticket_facts(offline, comment):
    service, req, key = session()
    offline.side_effect = [reply(GEN), reply(FACTS), reply(answer=comment)]
    first = await deliver(service, req, key)
    _, other, key2 = session()
    follow = WHY | dict(message="为什么蓝球选它？", reference=first.reference.model_dump(), reference_consent=True)
    card = await deliver(service, other, key2, follow)
    assert card.candidate is None and card.tool_result.fallback
    assert comment not in card.explanation
    assert "本注蓝球在全部蓝球中排第" in card.explanation
    assert "无法还原选中原因" in card.explanation
