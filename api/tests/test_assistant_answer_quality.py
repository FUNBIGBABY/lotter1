"""I12. Exercise live validation with fixed draws, synthetic replies and an isolated ledger."""

from uuid import uuid4

import pytest

from app.assistant_models import SuggestionInput, checked_candidate, prepare
from app.assistant_text import validate_answer
from app.assistant_trial import options, trial_app
from app.deepseek_budget import DeepSeekBudget
from app.service import ApiError, View
from app.source import sample_feed
from tests.test_assistant_followups import BLUE, CHANGED, RED, RULES, follow
from tests.test_assistant_metering import QUOTA, body, error, guest, send
from tests.test_assistant_questions import ANSWER, ASK, PICK, response
from tests.test_deepseek_trial import LIVE, ORIGIN, anyio_backend, offline


def context(edit=None):
    data = ASK
    if edit:
        reference = {key: ASK[key] for key in ("issue", "generation", "from_issue", "to_issue")}
        reference.update(token="a" * 64, answer=ANSWER, candidate=PICK)
        data = follow(ASK, reference, draft=RULES, edit=edit)
    feed = sample_feed("before")
    return prepare(View(feed.read(), feed.now()), SuggestionInput.model_validate(data))


def check(ctx, answer, ticket=None):
    return checked_candidate(ctx, dict(answer=answer, candidate=ticket, statistics=ctx.frequencies().model_dump()))


@pytest.mark.parametrize("answer", [
    "有 100％ 的概率中奖。", "中奖概率高达百分之百。", "这注能让中奖率翻倍。",
    "下一期一定能中一等奖。", "保 证 您 中奖。", "这组能增加您的中奖几率。",
    "历史并不能预测未来，但这注保证你中奖。", "下一期红球02一定开出。",
    "红球02在近30期中开出5次。", "最近二十期红球02开出五次。",
    "蓝球选近20期出现1次的09。", "红球02出现了六次。", "红球02的出现次数为8次。",
    "红球02共计开出8次。", "红球02开出5次，03出现8次。", "红球02在这10期里开出9次。",
    "红球02开出5次。02开出5次。", "蓝球09在近十期出现两次。", "红球 02 开出七十次。",
    "出现9次的是红球02。", "02号红球出现3次。", "红球02在最近10期开奖中出现8次。",
    "红球02开出\n8次。", "红球02出现了\n8 次。",
])
def test_false_claim_rejects_even_a_legal_ticket(answer):
    ctx = context()
    assert ctx.sample_size == 10 and ctx.red_counts[1] == 5 and ctx.blue_counts[8] == 1
    with pytest.raises(ApiError, match="INVALID_SUGGESTION"):
        check(ctx, answer, PICK)


@pytest.mark.parametrize("answer", [
    "任何策略都不可能提高中奖概率。", "历史数据并不意味着一定会中奖。", "不能保证您中奖。",
    "无法保证中奖，历史开出次数不代表未来概率。",
    "最近十期红球 02 的开出次数为五次，03 出现了 1 次。",
    "红球02在这10期里开出5次，蓝球09开出1次。",
    "红球02开出五次，蓝球02开出两次。", "红球选出现五次的02，蓝球选出现一次的09。",
    "红球０２出现了５次，蓝球０４开出零次。", "样本只有10期，没有足够的最近30期数据。",
    "红球 02 10 期中出现5次。", "没有任何策略能保证中奖。", "不代表下一期一定中奖。",
    "不能保证你一定中奖。", "无法保证下期一定开出。",
    "这注不会让你更容易中奖。", "这并不代表它更容易中奖。", "不 能保证中奖。",
    "红球02出现了\n5 次。",
])
def test_correct_claim_or_disclaimer_survives(answer):
    ctx = context()
    assert check(ctx, answer) is None
    validate_answer(answer, ctx.frequencies())


def test_new_checks_do_not_block_reading_older_answer_snapshots():
    stats = context().frequencies()
    validate_answer("红球02在近30期中开出5次。", stats)
    with pytest.raises(ValueError):
        validate_answer("红球02开出6次。", stats)


@pytest.mark.parametrize("edit, ticket, valid, wrong", [
    (RED, CHANGED, "红球03换成08。", "已将红球03换成09。"),
    (RED, CHANGED, "只将03改成08。", "仅把蓝球07换成08。"),
    (RED, CHANGED, "奇偶比从 3∶3 调整为 2∶4。", "已换成09。"),
    (RED, CHANGED, "红球03换成08，和值从21调整为26。", "红球03换成09，和值从21调整为26。"),
    (RED, CHANGED, "奇偶比从3比3调整为2比4。", "红球03改为09，奇偶比从3比3调整为2比4。"),
    (RED, CHANGED, "只改一颗红球，蓝球保留。", "红球01替换为08。"),
    (dict(color="red", remove=3), CHANGED, "红球由03换为08。", "红球03换成蓝球08。"),
    (BLUE, PICK | dict(blue=6), "已换成蓝球06，保留红球。", "蓝球从07换成05。"),
    (dict(color="blue", remove=7), PICK | dict(blue=6), "蓝球换成06。", "改为蓝球07。"),
])
def test_edit_description_is_bound_to_actual_change(edit, ticket, valid, wrong):
    ctx = context(edit)
    assert check(ctx, valid, ticket).model_dump() == ticket
    with pytest.raises(ApiError, match="INVALID_SUGGESTION"):
        check(ctx, wrong, ticket)


@pytest.mark.anyio
async def test_contradictory_edit_refunds_personal_slot_and_keeps_old_reference_usable(offline):
    app = trial_app(options(LIVE))
    request = ASK | dict(context_id=str(uuid4()), draft=RULES)
    wrong = "仅把红球03换成09。"
    offline.side_effect = [response(), response(CHANGED, wrong), response(CHANGED, "仅把红球03换成08。")]
    async with app.router.lifespan_context(app), guest(app) as http:
        http.headers["Origin"] = ORIGIN
        await http.get(QUOTA)
        ref = body(await send(http, **request))["reference"]
        change = follow(request, ref, message="将红球03换成08", edit=RED)
        rejected = await send(http, **change)
        error(rejected, 502, "INVALID_SUGGESTION")
        assert wrong not in rejected.text and body(await http.get(QUOTA))["remaining"] == 2
        assert body(await send(http, **change))["candidate"] == CHANGED
    ledger = DeepSeekBudget().snapshot()
    assert ledger["attempts"] == offline.call_count == 3
    assert ledger["success"] == 2 and ledger["failed"] == 1 and not ledger["pending"]
