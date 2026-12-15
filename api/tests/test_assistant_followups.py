"""I09 signed references, per-send consent and one-ball edits. All calls are offline."""

import json
from uuid import uuid4

import pytest
from pydantic import ValidationError

from app.assistant_models import SuggestionInput, SuggestionResult, prepare
from app.assistant_references import ReplySigner
from app.assistant_text import validate_answer
from app.assistant_trial import options, trial_app
from app.deepseek_budget import DeepSeekBudget
from app.service import ApiError, View
from app.source import sample_feed
from tests.test_assistant_metering import QUOTA, body, error, guest, send
from tests.test_assistant_questions import ANSWER, ASK, PICK, QUESTION, response
from tests.test_deepseek_trial import LIVE, ORIGIN, anyio_backend, offline

pytestmark = pytest.mark.anyio
EMPTY = dict(reds=[], blue=None)
RULES = dict(pick=EMPTY, locked=EMPTY, excluded=dict(reds=[10], blues=[9]))
RED = dict(color="red", remove=3, replace_with=8)
BLUE = dict(color="blue", remove=7, replace_with=6)
CHANGED = dict(reds=[1, 2, 4, 5, 6, 8], blue=7)
WHY = "为什么选了刚才这组号码？"


@pytest.mark.parametrize("wrong", [
    "蓝球避开05，选近10期出现2次的09。", "本次选了开出过2次的蓝球09。", "红球03开出1次。出现2次的09。",
])
def test_check_frequency_when_count_precedes_number(wrong):
    feed = sample_feed("before")
    stats = prepare(View(feed.read(), feed.now()), SuggestionInput.model_validate(ASK)).frequencies()
    validate_answer("选择出现1次的红球08和出现1次的蓝球09。", stats, QUESTION)
    with pytest.raises(ValueError):
        validate_answer(wrong, stats, QUESTION)


def follow(request, reference, **changes):
    return request | dict(reference=reference, reference_consent=True, message=WHY) | changes


def provider_input(offline, index):
    messages = json.loads(offline.call_args_list[index].args[0].content)["messages"]
    assert len(messages) == 2 and messages[0]["role"] == "system"
    assert "previous" in messages[0]["content"]
    return json.loads(messages[1]["content"])


async def test_reason_then_two_explicit_edits_use_exact_visible_excerpt(offline, caplog):
    caplog.set_level("INFO", logger="app.assistant_http")
    app = trial_app(options([*LIVE, "--guest-limit", "5"]))
    item = ASK | dict(context_id=str(uuid4()), draft=RULES)
    explanation = "不同区间的搭配。" * 17
    red_answer = "仅将红球03换成08。"
    offline.side_effect = [
        response(PICK, explanation), response(None, "保留了奇偶均衡的组合。"),
        response(CHANGED, red_answer), response(CHANGED | dict(blue=6), "只调整了蓝球。"),
    ]
    async with app.router.lifespan_context(app), guest(app) as http:
        http.headers["Origin"] = ORIGIN
        await http.get(QUOTA)
        first = body(await send(http, **item))["reference"]
        assert first["answer"] == explanation[:96] and first["candidate"] == PICK
        why = body(await send(http, **follow(item, first)))
        assert why["reference"]["candidate"] is None and why["candidate"] is None
        data = provider_input(offline, 1)
        system = json.loads(offline.call_args_list[1].args[0].content)["messages"][0]["content"]
        assert "红01=3,02=5,03=1,04=1,05=1,06=1，蓝07=1" in system
        assert explanation[:96] not in system and WHY not in system
        assert data["previous"] == {"answer": explanation[:96], "candidate": PICK}
        assert data["editing"] is False
        assert QUESTION not in str(data) and first["token"] not in str(data)
        assert item["context_id"] not in str(data)
        red = body(await send(http, **follow(item, first, message="把红球03换成08", edit=RED)))
        assert red["candidate"] == CHANGED
        data = provider_input(offline, 2)
        assert data["required_reds"] == CHANGED["reds"] and data["required_blue"] == 7
        assert data["excluded_reds"] == [3, 10] and data["editing"] is True
        blue = body(await send(http, **follow(item, red["reference"], message="把蓝球换成06", edit=BLUE)))
        assert blue["candidate"] == CHANGED | dict(blue=6)
        data = provider_input(offline, 3)
        system = json.loads(offline.call_args_list[3].args[0].content)["messages"][0]["content"]
        assert "08=1" in system and "03=1" not in system
        assert data["previous"] == dict(answer=red_answer, candidate=CHANGED)
        assert data["excluded_blues"] == [7, 9] and data["required_blue"] == 6
        assert data["required_reds"] == CHANGED["reds"]
        assert body(await http.get(QUOTA))["remaining"] == 1
        report = app.state.assistant_report.snapshot()
        for secret in (QUESTION, WHY, first["token"], item["context_id"], red_answer):
            assert secret not in str(report) + caplog.text
    assert offline.call_count == DeepSeekBudget().snapshot()["success"] == 4


async def test_wrong_owner_epoch_or_modified_fields_rejected_before_charging(offline):
    app = trial_app(options(LIVE))
    item = ASK | dict(context_id=str(uuid4()))
    offline.side_effect = [response()]
    async with app.router.lifespan_context(app), guest(app) as http, guest(app) as second:
        for client in (http, second):
            client.headers["Origin"] = ORIGIN
            await client.get(QUOTA)
        ref = body(await send(http, **item))["reference"]
        request = follow(item, ref)
        for changes in (dict(reference_consent=None), dict(question_consent=None),
                        dict(provider_consent=None), dict(action="complete"), dict(reference=None),
                        dict(edit=dict(color="red", remove=2)), dict(edit=RED | dict(replace_with=10))):
            error(await send(http, **(request | changes)), 422, "INVALID_QUERY")
        for changes in (dict(answer="替换说明"), dict(candidate=CHANGED), dict(issue="2026141"),
                        dict(generation=2), dict(from_issue="2026133"), dict(to_issue="2026140"),
                        dict(token="a" * 64)):
            error(await send(http, **follow(item, ref | changes)), 409, "REFERENCE_UNAVAILABLE")
        error(await send(second, **request), 409, "REFERENCE_UNAVAILABLE")
        for context in (None, str(uuid4())):
            error(await send(http, **(request | dict(context_id=context))), 409, "REFERENCE_UNAVAILABLE")
        runtime = app.state.assistant_runtime
        runtime.set_enabled(False)
        runtime.set_enabled(True)
        error(await send(http, **request), 409, "REFERENCE_UNAVAILABLE")
        assert body(await http.get(QUOTA))["remaining"] == 2
    assert offline.call_count == DeepSeekBudget().snapshot()["attempts"] == 1


async def test_signed_scope_cannot_be_moved_between_account_temporary_or_guest(offline):
    app = trial_app(options(LIVE))
    offline.side_effect = [response()]
    async with app.router.lifespan_context(app), guest(app) as http:
        http.headers["Origin"] = ORIGIN
        await http.get(QUOTA)
        result = SuggestionResult.model_validate_json((await send(http, **ASK)).content)
    signer = ReplySigner()
    scope = "ordinary:" + str(uuid4())
    signer.attach(result, scope, b"alice", 1)
    request = SuggestionInput.model_validate(follow(ASK, result.reference))
    signer.verify(request, scope, b"alice", 1)
    for wrong in ("temporary:" + scope, "guest:" + scope, "ordinary:" + str(uuid4()), None):
        with pytest.raises(ApiError):
            signer.verify(request, wrong, b"alice", 1)
    with pytest.raises(ApiError):
        signer.verify(request, scope, b"bob", 1)
    with pytest.raises(ApiError):
        ReplySigner().verify(request, scope, b"alice", 1)


@pytest.mark.parametrize("edit", [
    RED | dict(remove=20), RED | dict(replace_with=1), RED | dict(replace_with=3),
    RED | dict(replace_with=10), BLUE | dict(remove=2), BLUE | dict(replace_with=7),
    BLUE | dict(replace_with=9), BLUE | dict(replace_with=17), BLUE | dict(replace_with=True),
])
def test_illegal_or_duplicate_replacement(edit):
    reference = {key: ASK[key] for key in ("issue", "generation", "from_issue", "to_issue")}
    reference.update(token="a" * 64, answer=ANSWER, candidate=PICK)
    with pytest.raises(ValidationError):
        SuggestionInput.model_validate(follow(ASK, reference, draft=RULES, edit=edit))


@pytest.mark.parametrize("wrong", [PICK, None, CHANGED | dict(blue=8), PICK | dict(reds=[1, 2, 4, 5, 8, 12])])
async def test_open_replacement_rejects_no_change_or_any_other_change(offline, wrong):
    app = trial_app(options(LIVE))
    item = ASK | dict(context_id=str(uuid4()), draft=RULES)
    offline.side_effect = [response(), response(wrong), response(CHANGED)]
    async with app.router.lifespan_context(app), guest(app) as http:
        http.headers["Origin"] = ORIGIN
        await http.get(QUOTA)
        first = body(await send(http, **item))["reference"]
        request = follow(item, first, message="帮我换掉红球03", edit=dict(color="red", remove=3))
        error(await send(http, **request), 502, "INVALID_SUGGESTION")
        assert body(await http.get(QUOTA))["remaining"] == 2
        assert body(await send(http, **request))["candidate"] == CHANGED
    assert DeepSeekBudget().snapshot()["failed"] == 1


async def test_oversized_combined_input_keeps_earlier_answer_and_does_not_call_again(offline):
    app = trial_app(options(LIVE))
    item = ASK | dict(context_id=str(uuid4()))
    offline.side_effect = [response(PICK, "这是前文。" * 20)]
    async with app.router.lifespan_context(app), guest(app) as http:
        http.headers["Origin"] = ORIGIN
        await http.get(QUOTA)
        first = body(await send(http, **item))["reference"]
        error(await send(http, **follow(item, first, message="问" * 256)), 422, "INPUT_LIMIT")
        assert body(await http.get(QUOTA))["remaining"] == 2
    assert offline.call_count == DeepSeekBudget().snapshot()["attempts"] == 1
