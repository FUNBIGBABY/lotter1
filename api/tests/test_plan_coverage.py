"""AI19: held-out expressions, omission, correction, and the local receipt boundary."""

import json

import pytest

from app.intent_plan import PlanCheck, checked_plan, compile_plan
from app.plan_workflow import Reading, prepare
from tests.test_conversations import body, error
from tests.test_deepseek_trial import anyio_backend, offline
from tests.test_plan_http import INPUT, PLAN, PROPOSAL, patch_replies, reply, site

ASK = INPUT | dict(include_workflow=True, include_review=True, include_gaps=True)
ONLY_KNOWN = PROPOSAL | dict(use="all", rules=[])
PREFIX = "来两注，蓝球不同，"


def rule(kind, values, *sources, soft=False):
    return dict(kind=kind, targets=[0], values=values, soft=soft, sources=list(sources))


def compile_review(text, proposal):
    reading = Reading(text)
    plan, need = prepare(text, reading)
    assert plan and not need
    check = PlanCheck(reading=reading, include_gaps=True, requests=1)
    result = compile_plan(proposal, text, check, planning=plan, retain_sources=True)
    return result, check


@pytest.mark.parametrize(("extra", "kind", "values"), [
    ("红色奇偶来个对半分", "odd", [3]),
    ("红色的大号小号各占半壁江山", "small", [3]),
    ("红色球的和值给我收在90到105之间", "sum", [90, 105]),
    ("红球跨度甭跑出16到26这个范围", "span", [16, 26]),
    ("红色这边连号一个也不许有", "run", [1]),
    ("蓝球给个双数的吧", "blue_odd", [0]),
    ("红球里头08那颗我可不想见", "avoid_red", [8]),
    ("红色里面固定一个球就好啦29", "keep_red", [29]),
    ("红球在三区里平摊一下", "zones", [2, 2, 2]),
])
def test_each_untranslated_dimension_needs_a_witness(extra, kind, values):
    text = PREFIX + extra + "。"
    candidate, check = compile_review(text, ONLY_KNOWN)
    assert candidate is None and check.missing == (3,) and check.correctable
    assert check.reading.excerpts(check.missing) == [extra]
    complete = ONLY_KNOWN | dict(rules=[rule(kind, values, 3)])
    result, check = compile_review(text, complete)
    assert result and result.status == "ready" and not check.missing
    # Clues never upgrade an interpretation into a verified fact.
    assert not check.reading.review(2).complete
    assert checked_plan(result, text, check)


@pytest.mark.parametrize("extra", [
    "客气话就不多说了", "蓝球其他方面随便", "奇偶没有要求", "纯属好奇", "偶尔试试", "拜托啦",
    "剩余的让你安排", "我和邻居每个人拿一张",
])
def test_context_and_unrestricted_phrases_are_not_omissions(extra):
    result, check = compile_review(PREFIX + extra, ONLY_KNOWN)
    assert result and result.status == "ready" and not check.missing


@pytest.mark.parametrize("candidate", [
    PROPOSAL | dict(rules=[rule("distinct_blue", [], 2, 3)]),
    ONLY_KNOWN | dict(rules=[rule("keep_blue", [8], 3)]),
    ONLY_KNOWN | dict(rules=[rule("keep_red", [8], 3)]),
])
def test_widening_the_quote_wrong_colour_or_direction_cannot_hide_the_gap(candidate):
    result, check = compile_review(PREFIX + "红球里头08那颗我可不想见。", candidate)
    assert result is None and check.missing == (3,)


def test_two_dimensions_in_one_clause_and_independent_receipt_check():
    text = PREFIX + "红球奇偶对半而且连号也要躲一躲。"
    parity = rule("odd", [3], 3)
    result, check = compile_review(text, ONLY_KNOWN | dict(rules=[parity]))
    assert result is None and check.missing == (3,)
    result, check = compile_review(text, ONLY_KNOWN | dict(rules=[parity, rule("run", [1], 3)]))
    assert result and result.status == "ready"
    result.evidence.pop()
    result.spec.rules.pop()
    assert checked_plan(result, text, check) is None and check.missing == (3,)


def test_a_spanning_quote_cannot_certify_uncited_intermediate_requirements():
    text = PREFIX + "我希望红球奇偶平分，其他也按奇偶对半。"
    result, check = compile_review(text, ONLY_KNOWN | dict(rules=[rule("odd", [3], 2, 4)]))
    assert result is None and check.missing == (3,)


@pytest.mark.anyio
@pytest.mark.parametrize(("consent", "repaired"), [(False, False), (True, False), (True, True)])
async def test_one_consent_one_bounded_recheck_only_of_local_clues(site, offline, consent, repaired):
    extra = "红的奇偶各占半壁江山"
    question = PREFIX + extra + "。"
    correction = dict(rule=rule("odd", [3], 3)) if repaired else dict(use=1)
    offline.side_effect = patch_replies(ONLY_KNOWN, dict(id=2, op="add", **correction))
    result = body(await site.http.post(PLAN, json=ASK | dict(message=question, repair_consent=consent)))
    assert offline.call_count == (2 if consent else 1)
    if consent:
        calls = [json.loads(json.loads(c.args[0].content)["messages"][1]["content"]) for c in offline.call_args_list]
        hints = calls[1].pop("feedback")
        assert calls[0] == calls[1] and hints["missing"] == [3]
        assert hints["verified_rules"] == calls[0]["planning"]["known"]
        assert result["requests"] == 2 and result["repair_reason"] == "evidence"
    if repaired:
        assert result["status"] == "ready" and result["gaps"] == []
        assert [r["kind"] for r in result["spec"]["rules"]] == ["distinct_blue", "odd"]
    else:
        assert result["status"] == "clarify" and result["gaps"] == [extra]
        assert result["review"] is result["spec"] is None and not result["evidence"]
        assert result["workflow"] == dict(need="conditions", steps=[])
    assert extra not in str(site.report.snapshot())


@pytest.mark.anyio
@pytest.mark.parametrize("bad", [dict(include_gaps=1), dict(include_gaps=None), dict(include_gaps="yes"),
                                 dict(include_review=False), dict(gaps=["x"])])
async def test_no_caller_supplied_gaps_or_implicit_activation(site, offline, bad):
    error(await site.http.post(PLAN, json=ASK | bad), 422, "INVALID_QUERY")
    offline.assert_not_called()


@pytest.mark.anyio
async def test_model_supplied_gaps_are_not_echoed_or_retried(site, offline):
    offline.side_effect = [reply(PROPOSAL | dict(gaps=["forged"]))]
    result = body(await site.http.post(PLAN, json=ASK | dict(repair_consent=True)))
    assert result["status"] == "clarify" and not result["gaps"] and offline.call_count == 1
    assert "forged" not in str(result)


def test_only_distinct_bounded_excerpts_from_this_question():
    parts = ["原话" * 81, "同一条", "同一条", "另一条", "第三条", "第四条"]
    reading = Reading("，".join(parts))
    assert reading.excerpts((1, 2, 3, 4, 5, 6)) == ["同一条", "另一条", "第三条"]


@pytest.mark.parametrize(("initial", "replacement"), [
    ("蓝色本想定06，算了", "蓝色改定12"),
    ("蓝球原来想固定06", "蓝球换成12"),
    ("蓝号原打算选06，不对", "蓝球改为12"),
])
def test_retraction_is_local_to_one_subject_and_colour(initial, replacement):
    text = f"一注，{initial}，{replacement}，红球一定得留06。"
    end = text.count("，") + 1
    request = ONLY_KNOWN | dict(count=1, rules=[rule("keep_red", [6], end)])
    result, check = compile_review(text, request)
    assert result and result.status == "ready" and not check.missing
    assert [(r.kind, r.values) for r in result.spec.rules] == [("keep_blue", [12]), ("keep_red", [6])]
    assert result.evidence[0] == replacement
    # Keeping the cancelled value as an additional choice is not equivalent.
    bad = request | dict(rules=[*request["rules"], rule("keep_blue", [6], 2, end - 1)])
    assert compile_review(text, bad)[0] is None


@pytest.mark.parametrize("text", [
    "一注，蓝色本想定06，红色改定12。",
    "两注，第一注蓝色本想定06，第二注蓝色改定12。",
    "一注，蓝色排除06，算了，蓝色改定12。",
    "一注，蓝色本想定06，红球得有20，蓝色改定12。",
])
def test_new_requirement_does_not_erase_another_scope_action_or_colour(text):
    assert not Reading(text).facts(2 if "两注" in text else 1).withdrawn


def test_unresolved_pronoun_does_not_allow_a_partial_reply():
    text = PREFIX + "红色我决定排除这两个数字。"
    result, check = compile_review(text, ONLY_KNOWN)
    assert result is None and check.missing == (3,)


def test_all_omitted_known_requirements_share_the_one_correction():
    text = PREFIX + "每注保留红球12，排除红球30，和值90到110。"
    candidate, check = compile_review(text, PROPOSAL)
    assert candidate is None and check.missing == (3, 4, 5)


@pytest.mark.parametrize("total", ["加起来这三张", "总共三张", "合计3张"])
def test_a_total_can_also_introduce_a_shared_condition(total):
    text = f"先给一张，红球排除08。再给两张，红球保留08。{total}的蓝球都不能重样。"
    proposal = dict(status="ready", count=3, periods=None, rules=[
        rule("avoid_red", [8], 1, 2) | dict(targets=[1]),
        rule("keep_red", [8], 3, 4) | dict(targets=[2, 3]),
        rule("distinct_blue", [], 5),
    ])
    result, check = compile_review(text, proposal)
    assert result and result.status == "ready" and not check.missing
    assert prepare(text.replace(total, "合计四张"))[1] == "count"


@pytest.mark.parametrize(("text", "need"), [
    ("帮忙来一注，球号10，选红还是蓝我晚点决定。", "ball"),
    ("帮忙来一注，先看过去一百零七期，再挑两个热号。", "periods"),
    ("帮忙来一注，先看过去两百期，再挑两个热号。", "periods"),
])
def test_clarification_follows_the_unresolved_quantity(text, need):
    assert prepare(text, Reading(text))[1] == need
