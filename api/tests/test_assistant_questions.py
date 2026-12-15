"""I08 single-turn questions with the paid transport replaced before app creation."""

import json
from uuid import uuid4

import httpx
import pytest
from pydantic import ValidationError

from app.assistant_models import SuggestionInput, checked_candidate, prepare
from app.assistant_trial import options, trial_app
from app.conversation_models import ConversationInput, ConversationTurn
from app.conversation_store import read_turn
from app.deepseek_budget import DeepSeekBudget
from app.deepseek_transport import MODEL
from app.service import ApiError, View
from app.source import sample_feed
from tests.test_assistant_metering import QUOTA, body, error, guest, send
from tests.test_deepseek_trial import LIVE, ORIGIN, anyio_backend, offline

QUESTION = "你可以根据过去10期中奖走势为我生成一期吗"
ANSWER = "红球02开出5次，也选入了出现较少的号码，形成一组不同频次的组合。"
LOCK = {"reds": [2], "blue": 7}
PICK = {"reds": [1, 2, 3, 4, 5, 6], "blue": 7}
ASK = dict(issue="2026142", generation=1, from_issue="2026132", to_issue="2026141",
           draft_version=3, action="ask", message=QUESTION, provider_consent="deepseek",
           question_consent=True, draft=dict(locked=LOCK, pick=LOCK, excluded=dict(reds=[10], blues=[9])))


def response(candidate=PICK, text=ANSWER):
    result = json.dumps(dict(answer=text, candidate=candidate), ensure_ascii=False)
    return httpx.Response(200, json=dict(
        model=MODEL, usage=dict(prompt_tokens=300, completion_tokens=64),
        choices=[dict(finish_reason="stop", message=dict(role="assistant", content=result))],
    ))


def test_question_needs_verified_draws_and_cannot_read_preferences():
    feed = sample_feed("before")
    view = View(feed.read(), feed.now())
    request = SuggestionInput.model_validate(ASK)
    for row in view.history:
        row.result_state = "review"
    with pytest.raises(ApiError, match="NO_VERIFIED_DRAWS") as exc:
        prepare(view, request)
    assert exc.value.status == 409
    ordinary = dict(mode="ordinary", conversation_id=None, base_version=0, suggestion=ASK)
    ConversationInput.model_validate(ordinary)
    for changes in [dict(memory_version=1), dict(mode="temporary", memory_version=1,
                                                   temporary_grant=str(uuid4()))]:
        with pytest.raises(ValidationError):
            ConversationInput.model_validate(ordinary | changes)


@pytest.mark.parametrize("changes", [
    {"answer": " "}, {"answer": "你" * 321}, {"answer": QUESTION}, {"answer": "请看 https://example.org"},
    {"answer": "红球02开出6次"}, {"answer": "蓝球 17 出现过 0 次"}, {"answer": "红球00开出2次"},
    {"answer": "这组保证中奖"}, {"answer": "这组能提高中奖概率"}, {"answer": "<img src=x>"},
    {"answer": "示例 test@example.org"}, {"answer": "abc\u202edef"}, {"answer": 3},
    {"candidate": PICK | {"blue": 8}}, {"candidate": PICK | {"reds": [1, 2, 3, 4, 5, 10]}},
    {"candidate": PICK | {"reds": [1, 3, 4, 5, 6, 7]}}, {"action": "save"}, {"statistics": {}},
])
def test_untrusted_prose_and_cards_fail_together(changes):
    feed = sample_feed("before")
    ctx = prepare(View(feed.read(), feed.now()), SuggestionInput.model_validate(ASK))
    valid = dict(answer=ANSWER, statistics=ctx.frequencies().model_dump(), candidate=PICK)
    assert checked_candidate(ctx, valid).blue == 7
    assert checked_candidate(ctx, valid | dict(answer="历史次数不能提高中奖概率。", candidate=None)) is None
    with pytest.raises(ApiError) as exc:
        checked_candidate(ctx, valid | changes)
    assert exc.value.problem.code == "INVALID_SUGGESTION"


@pytest.mark.anyio
async def test_consent_privacy_and_mode_checked_before_reserving(offline, caplog):
    caplog.set_level("INFO", logger="app.assistant_http")
    for flags in (["--enable"], LIVE):
        app = trial_app(options(flags))
        async with app.router.lifespan_context(app), guest(app) as http:
            await http.get(QUOTA)
            error(await send(http, **ASK), 422, "INVALID_QUERY")
            http.headers["Origin"] = ORIGIN
            changes = [
                dict(question_consent=False), dict(question_consent="true"), dict(provider_consent=None),
                dict(action="suggest"), dict(message=" "), dict(draft=None),
                dict(draft=ASK["draft"] | {"pick": PICK}), dict(message="x" * 257),
                dict(message="", provider_consent=None, question_consent=None),
                *[dict(message=secret) for secret in ("我的密码123", "sk-secret123456789", "test@example.org",
                                                     "１３８１２３４５６７８", "看这个 https://example.org", "x\u202ey")],
            ]
            for overrides in changes if flags == LIVE else [{}]:
                rejected = await send(http, **(ASK | overrides))
                error(rejected, 422, "INVALID_QUERY")
                assert QUESTION not in rejected.text
            assert body(await http.get(QUOTA))["remaining"] == 3
    offline.assert_not_called()
    assert DeepSeekBudget().snapshot()["attempts"] == 0
    assert QUESTION not in caplog.text and "secret123456789" not in caplog.text


@pytest.mark.anyio
async def test_single_turn_answers_and_one_reservation_even_on_invalid_response(offline, caplog):
    caplog.set_level("INFO", logger="app.assistant_http")
    app = trial_app(options(LIVE))
    text = "蓝球02开出2次，历史频次不能预测未来。"
    question = "最近10期蓝球02出现过几次？"
    offline.side_effect = [response(), response(None, text), response(None, "蓝球02开出9次")]
    async with app.router.lifespan_context(app), guest(app) as http:
        await http.get(QUOTA)
        http.headers["Origin"] = ORIGIN
        key = uuid4()
        reply = body(await send(http, key, **ASK))
        assert not reply["simulated"] and reply["action"] == "ask"
        assert reply["candidate"] == PICK and reply["explanation"] == ANSWER
        assert reply["statistics"]["sample_size"] == 10
        error(await send(http, key, **ASK), 409, "REQUEST_COMPLETED")
        pure = body(await send(http, **(ASK | dict(message=question))))
        assert pure["candidate"] is None and pure["explanation"] == text
        for result in (reply, pure):
            snapshot = dict(ASK, provider_consent=None, question_consent=None, message="")
            turn = ConversationTurn.model_validate_json(json.dumps(dict(
                version=1, label="自然语言提问", suggestion=snapshot, result=result)))
            prompt = 1, "user", turn.label, turn.result.issue, None
            entry = 2, "assistant", turn.result.explanation, turn.result.issue, turn.model_dump_json()
            assert read_turn(prompt, entry, 1) == turn
            turn.suggestion = SuggestionInput.model_validate(ASK)
            with pytest.raises(ApiError):
                read_turn(prompt, (*entry[:4], turn.model_dump_json()), 1)
        error(await send(http, **ASK), 502, "INVALID_SUGGESTION")
        assert body(await http.get(QUOTA))["remaining"] == 1
        report = app.state.assistant_report.snapshot()
        assert report["deepseek_lifetime"]["attempts"] == 3
        assert report["deepseek_lifetime"]["failed"] == 1
        assert not any(s in caplog.text + str(report) for s in (QUESTION, question, ANSWER, text))
        assert offline.call_count == 3
        messages = json.loads(offline.call_args_list[1].args[0].content)["messages"]
        assert len(messages) == 2 and QUESTION not in str(messages) and ANSWER not in str(messages)
        assert json.loads(messages[1]["content"])["question"] == question
