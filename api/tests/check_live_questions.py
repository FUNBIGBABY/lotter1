"""L05 real-mode browser rehearsal with synthetic draws and an offline model only."""

import argparse
import asyncio
import json
import os
import secrets
import socket
import subprocess
from dataclasses import replace
from functools import partial
from pathlib import Path
from tempfile import TemporaryDirectory

import httpx

from app.draw_monitor import DrawMonitor
from tests.check_deepseek import offline
from tests.native_postgres import API
from tests.personal_storage import personal_storage
from tests.serve_account import WEB
from tests.serve_live import PUBLIC, synthetic_pages
from tests.serve_personal import make_site, personal_assistant, running_site

PICK = "请根据最近20期中奖球预测最有可能的一注球"
BAD_RATIO = "帮我选一注，让红球有3个奇数3个偶数，和值95到105，别有连号。"
WRONG = dict(answer="参考搭配", candidate=dict(reds=[5, 9, 14, 18, 25, 31], blue=7))
WITH_RULES = "根据最近20期，保留红球01，排除蓝球05，给我一注"
REPEAT = "再来一注，同样的要求"
CORRECTION = "我说错了，红球不是01，是18，别的都不变"
EXPAND = "那换成近30期呢？"
EXPLAIN = "再详细解释一下"
FIRST = dict(answer="给你一注参考，历史样本不能预测下期开奖。",
             candidate=dict(reds=[1, 4, 5, 10, 12, 33], blue=2))
FIRST_CHECKED = dict(FIRST, answer="本注红球和值 65，跨度 32，奇偶 3:3。所选 20 期内，蓝球 02 开出 2 次，按次数从多到少排第 1。")
SECOND = dict(answer="这段已核实样本的红球平均和值为65，平均跨度为32。", candidate=None)
THIRD = dict(answer="跨度用最大红球号减去最小红球号，和值则是六个红球号的总和。", candidate=None)
CORRECTED = dict(answer="已将红球01换成18，其余号码不变。",
                 candidate=dict(reds=[4, 5, 10, 12, 18, 33], blue=2))
REPEATED = dict(answer="沿用上次保留和排除的要求，重新搭配一注。",
                candidate=dict(reds=[1, 3, 8, 11, 16, 31], blue=4))


def respond(request: httpx.Request) -> httpx.Response:
    """Check the independent arithmetic at the actual outbound HTTP boundary."""
    payload = json.loads(request.content)
    assert [m["role"] for m in payload["messages"]] == ["system", "user"]
    body = json.loads(payload["messages"][1]["content"])
    question = body["question"]
    size, previous, answer = {
        PICK: (20, None, FIRST),
        BAD_RATIO: (10, None, WRONG),
        WITH_RULES: (20, None, FIRST),
        REPEAT: (20, FIRST_CHECKED, REPEATED),
        CORRECTION: (20, FIRST_CHECKED, CORRECTED),
        EXPAND: (30, FIRST_CHECKED, SECOND),
        EXPLAIN: (30, SECOND, THIRD),
    }[question]
    fields = {"action", "question", "statistics", "analysis", "variant",
              "required_reds", "excluded_reds", "required_blue", "excluded_blues"}
    if previous:
        fields.update(("previous", "editing"))
        assert body["previous"] == previous and body["editing"] is (question == CORRECTION)
    assert set(body) == fields and body["action"] == "ask"
    if question in (WITH_RULES, EXPAND, EXPLAIN, REPEAT):
        assert body["required_reds"] == [1] and body["excluded_blues"] == [5]
        assert body["required_blue"] is None and body["excluded_reds"] == []
    if question == PICK:
        # A fresh temporary chat must not receive constraints from the ordinary one.
        assert body["required_reds"] == body["excluded_blues"] == []
    if question == CORRECTION:
        assert body["required_reds"] == CORRECTED["candidate"]["reds"]
        assert body["required_blue"] == 2
        assert body["excluded_reds"] == [1] and body["excluded_blues"] == []
    # synthetic_pages fixes the red balls and cycles the blue through 01..16.
    blues = [1 + n % 16 for n in range(100 - size, 100)]
    assert body["statistics"] == {
        "sample_size": size,
        "red_counts": [size if n in (1, 4, 5, 10, 12, 33) else 0 for n in range(1, 34)],
        "blue_counts": [blues.count(n) for n in range(1, 17)],
    }
    assert body["analysis"] == {
        "sum": [65, 65, 65], "span": [32, 32, 32],
        "odd_even": [3 * size, 3 * size], "small_large": [5 * size, size], "zones": [4 * size, size, size],
        "consecutive": size, "repeat": [size - 1, size - 1], "skipped": 0, "gaps": 0,
    }
    return httpx.Response(200, json={
        "model": "deepseek-flash",
        "choices": [{"message": {"role": "assistant", "content": json.dumps(answer)}, "finish_reason": "stop"}],
        "usage": {"prompt_tokens": 600, "completion_tokens": 100, "prompt_cache_hit_tokens": 0},
    })


def interpretation_draws():
    # In the final twenty draws, some numbers hit five times and others ten.
    # Even after excluding the previous draw, 01, 05 and 16 qualify at eight.
    pools = ((1, 4, 5, 10, 12, 33), (1, 6, 9, 14, 16, 28),
             (3, 5, 16, 23, 30, 32), (4, 10, 15, 19, 21, 33))
    return tuple([replace(draw, reds=pools[i % len(pools)]) for i, draw in enumerate(source)]
                 for source in synthetic_pages())


def interpretation_response(request: httpx.Request, *, replay: list[dict]) -> httpx.Response:
    payload = json.loads(request.content)
    assert [m["role"] for m in payload["messages"]] == ["system", "user"] and "tools" not in payload
    user = json.loads(payload["messages"][1]["content"])
    correction = "feedback" in user
    assert set(user) - {"planning"} == ({"clauses", "feedback"} if correction else {"clauses"})
    if "planning" in user:
        assert set(user["planning"]) - {"checks"} == {"count", "periods", "known", "remaining"}
    clauses = user["clauses"]
    assert list(clauses) == [str(i) for i in range(1, len(clauses) + 1)]
    question = "".join(clauses.values())
    recoverable = "配两注，第一注保留红球27，第二注排除红球27，蓝球各不相同。"
    unresolved = "配两注，第一注保留红球13，第二注排除红球13，蓝球各不相同。"
    malformed = "配两注，第一注保留红球24，第二注排除红球24，蓝球各不相同。"
    reversed_action = "来两注，第一注必须保留红球08，第二注尽量排除蓝球06。"
    wrong_color = "来两注，第一注必须保留红球09，第二注尽量排除蓝球07。"
    lost = "来两注，蓝球不同，红色的奇偶给我平分一下。"
    again = "来两注，蓝球不同，红色的奇偶帮忙对半分。"
    repaired = "来三注，前两注保留红球05，最后一注排除红球05，每注红球的奇偶请对半分，蓝球各不相同。"
    regressed = repaired.replace("05", "16")
    relaxed = "来两注，第一注红球保留07和14，第二注也保留这两个号，第二注做不到也行。"
    if correction and question == relaxed:
        feedback = user["feedback"]
        assert feedback["reason"] == "evidence" and feedback["missing"] == [3]
        assert feedback["keep_known"] == [1] and feedback["fix_known"] == []
        assert feedback["recheck"] == user["planning"]["checks"]
    elif correction and question in (repaired, regressed):
        assert user["feedback"]["missing"] == [4]
        assert user["feedback"]["reason"] == "evidence"
        assert user["feedback"]["verified_rules"] == user["planning"]["known"]
        assert user["feedback"]["keep_known"] == [1, 2, 3] and user["feedback"]["fix_known"] == []
        assert user["feedback"]["recheck"] == user["planning"]["checks"]
    elif correction and question in (lost, again):
        assert user["feedback"]["missing"] == [3]
        assert user["feedback"]["reason"] == "evidence"
    elif correction:
        assert question in (recoverable, unresolved, malformed, reversed_action, wrong_color)
        expected = "target" if question in (recoverable, unresolved, malformed) else "ball"
        assert user["feedback"]["reason"] == expected

    def rule(kind, target, values, source, soft=False):
        return dict(kind=kind, targets=[target], values=values, soft=soft, sources=[source])

    def patch(*tasks):
        # Verify the write scope independently. Nothing from the locked
        # portion should have to be echoed in a successful correction.
        plan = user["feedback"]["patch"]
        assert set(plan) == {"revision", "tasks"} and plan["tasks"] == list(tasks)
        assert isinstance(plan["revision"], str) and plan["revision"]
        assert "patch" in payload["messages"][0]["content"]
        return dict(status="patch", revision=plan["revision"], edits=[])

    if question in ("来两注，按近18期看，红球每注三个奇数，蓝球别撞车。",
                    "来两注，按近18期看，红球每注奇数恰好占一半，蓝球别撞车。",
                    "来两注，按近18期看，红球每注三个奇数，蓝球别挑到相同的。"):
        # The model proposes the same two rules in all three cases. The
        # independent review must vary with the source, not this response.
        rules = [rule("odd", 0, [3], 3), rule("distinct_blue", 0, [], 4)]
        known = [item for item, text in zip(rules, ("红球每注三个奇数", "蓝球别撞车")) if text in question]
        assert user["planning"]["known"] == known
        proposal = dict(status="ready", count=2, rules=rules, periods=18)
    elif question in (lost, again):
        proposal = dict(status="ready", count=2, rules=[], periods=None, use="all")
        if correction:
            proposal = patch(dict(id=2, op="add", check=1))
            value = 3 if question == lost else 2
            proposal["edits"].append(dict(id=2, op="add", rule=rule("odd", 0, [value], 3)))
            # Reopen the exact same question after cancelling a correct
            # preview. Replay the original patch, including its old revision.
            if question == lost:
                if replay:
                    prior = replay.pop()
                    assert prior["edits"] == proposal["edits"] and prior["revision"] != proposal["revision"]
                    proposal = prior
                else:
                    replay.append(proposal)
    elif question in (repaired, regressed):
        ball = 5 if question == repaired else 16
        assert user["planning"]["known"] == [rule("keep_red", 1, [ball], 2) | dict(targets=[1, 2]),
                                               rule("avoid_red", 3, [ball], 3), rule("distinct_blue", 0, [], 5)]
        assert user["planning"]["checks"] == [dict(source=4, kinds=["odd"], targets=[0], values=[3], soft=False)]
        proposal = dict(status="ready", count=3, periods=None, rules=[], use="all")
        if correction:
            proposal = patch(dict(id=4, op="add", check=1))
            proposal["edits"].append(dict(id=4, op="add", rule=rule("odd", 0, [3], 4)))
            if question == regressed:
                # Even after restoring parity, a write to the locked third
                # ticket must block the whole plan and identify that clause.
                proposal["edits"].append(dict(id=2, op="remove"))
    elif question == "按最近12期帮我挑三注，前两注保留红球01，最后一注排除红球01，每注至少两个红球出现至少6次，蓝球各不相同。":
        assert user["planning"]["periods"] == 12
        proposal = dict(status="ready", count=3, periods=12, rules=[], use="all")
    elif question == "来四注，前两注蓝球固定08，第二注蓝球改为13，后两注蓝球固定06。":
        assert user["planning"]["known"] == [rule("keep_blue", 1, [8], 2), rule("keep_blue", 2, [13], 3),
                                               rule("keep_blue", 3, [6], 4) | dict(targets=[3, 4])]
        proposal = dict(status="ready", count=4, periods=None, rules=[], use="all")
    elif question == "帮我配三注，蓝球先都定06。等等，第二注改成11。红球每注都排除11。能不出连号就更好。":
        # The replacement has no colour on its own. Cite both the original
        # subject and the change, without moving the red exclusion to blue.
        rules = [rule("keep_blue", 1, [6], 2) | dict(targets=[1, 3]),
                 rule("keep_blue", 2, [11], 4) | dict(sources=[2, 4]), rule("avoid_red", 0, [11], 5)]
        assert user["planning"]["known"] == rules
        proposal = dict(status="ready", count=3, periods=None, rules=[*rules, rule("run", 0, [1], 6, soft=True)])
    elif question == relaxed:
        first = rule("keep_red", 1, [7, 14], 2)
        assert user["planning"]["known"] == [first]
        assert user["planning"]["checks"] == [
            dict(source=3, kinds=["keep_red"], targets=[2], number=n, soft=True, antecedent=2, linked=[4])
            for n in (7, 14)
        ]
        # Deliberately misread a later qualifier as mandatory. Only a
        # separately authorized correction can repair this proposal.
        second = rule("keep_red", 2, [7, 14], 3) | dict(sources=[2, 3, 4])
        if correction:
            proposal = patch(dict(id=2, op="replace", check=1), dict(id=3, op="replace", check=2))
            for number, task in [(7, 2), (14, 3)]:
                proposal["edits"].append(dict(id=task, op="replace", rule=second | dict(soft=True, values=[number])))
        else:
            proposal = dict(status="ready", count=2, periods=None, rules=[first, second])
    elif question == "做两注，蓝球不同，第一注保留红球06。":
        assert user["planning"]["known"] == [rule("distinct_blue", 0, [], 2), rule("keep_red", 1, [6], 3)]
        # The full reference is sufficient here. No extra request is needed
        # just to repeat the empty list of additional rules.
        proposal = dict(status="ready", count=2, periods=None, use="all")
    elif question == "来两注，蓝球不同。":
        # Even a valid reference cannot make an unsolicited action safe.
        assert user["planning"]["known"] == [rule("distinct_blue", 0, [], 2)]
        proposal = dict(status="ready", count=2, periods=None, use="all", rules=[], action="NEVER_DISPLAY")
    elif question == "来两注，第三注保留红球12。":
        # No safe index exists. An old-format clarification still receives
        # the locally diagnosed need without a second call.
        assert "planning" not in user
        proposal = dict(status="clarify", count=None, periods=None, rules=[])
    elif question == "帮我配两注，避开08。":
        assert user["planning"]["known"] == []
        proposal = dict(status="clarify", count=None, periods=None, rules=[], need="ball")
    elif question == "帮我选两注，参考最近20期，避开上期，每注至少两个红球出现至少8次，两注蓝球不同。":
        # The model can refer to an independently verified requirement by
        # its 1-based index. No frequency table or previous draw is sent.
        planning = user["planning"]
        assert planning["count"] == 2 and planning["periods"] == 20
        rules = [rule("avoid_previous", 0, [], 3), rule("frequency", 0, [2, 8], 4)]
        assert planning["remaining"] == [1, 2]
        assert planning["known"] == [*rules, rule("distinct_blue", 0, [], 5)]
        shared = len(planning["known"])
        proposal = dict(status="ready", count=2, periods=20, rules=rules, use=[shared])
    elif question == "帮我选一注，保留红球08和17，蓝球随意":
        # Grounded quote, but the interpreter lost an explicit requirement.
        proposal = dict(status="ready", count=1, rules=[rule("keep_red", 0, [8], 2)], periods=None)
    elif question in (reversed_action, wrong_color):
        # Every response cites the right sentence, ticket and number. One
        # correction fixes the action. The other fixes colour but turns a
        # preference into a requirement, so it must still be rejected.
        red, blue = (8, 6) if question == reversed_action else (9, 7)
        first = rule("keep_red", 1, [red], 2)
        second = rule("avoid_blue", 2, [blue], 3, soft=True)
        if correction:
            assert user["feedback"]["verified_rules"] == [first, second]
            proposal = patch(dict(id=2, op="replace", known=2))
            update = dict(use=2) if question == reversed_action else dict(rule=second | dict(soft=False))
            proposal["edits"].append(dict(id=2, op="replace", **update))
        else:
            second = second | dict(kind="keep_blue" if question == reversed_action else "avoid_red")
            proposal = dict(status="ready", count=2, rules=[first, second], periods=None)
    elif question in ("请给我两注，第一注保留红球18，第二注排除红球18，两注蓝球不同。",
                      "请给我两注，第一注保留红球23，第二注排除红球23，两注蓝球不同。",
                      recoverable, unresolved, malformed):
        # Swapping targets keeps all values and quotations valid, but assigns
        # each condition to the wrong ticket. Only a fully corrected
        # proposal may pass after targeted feedback.
        ball = int(clauses["2"].split("红球")[1][:2])
        keep, avoid = (1, 2) if ball == 18 or (correction and question in (recoverable, malformed)) else (2, 1)
        rules = [rule("keep_red", keep, [ball], 2), rule("avoid_red", avoid, [ball], 3),
                 rule("distinct_blue", 0, [], 4)]
        if correction and question == malformed:
            # The scope is fixed, but the model omitted a required strength.
            # Report the final failure separately from the original problem.
            del rules[1]["soft"]
        if correction:
            proposal = patch(dict(id=1, op="replace", known=1), dict(id=2, op="replace", known=2))
            # Send edits out of order to verify binding by ID. The original
            # cross-ticket restriction must survive separately.
            proposal["edits"] = [dict(id=i, op="replace", rule=rules[i - 1]) for i in (2, 1)]
        else:
            proposal = dict(status="ready", count=2, rules=rules, periods=None)
    else:
        assert question in ("给我搭一组，想匀一点", "一注，保证能中大奖")
        proposal = dict(status="clarify", count=None, periods=None, rules=[])
        if "保证" in question:
            proposal["candidate"] = dict(reds=[1, 2, 3, 4, 5, 6], blue=7)
    message = dict(role="assistant", content=json.dumps(proposal))
    return httpx.Response(200, json=dict(model="deepseek-flash", choices=[dict(message=message, finish_reason="stop")],
                                        usage=dict(prompt_tokens=880, completion_tokens=120)))


def entry_draws():
    # Five hits in twenty for R08. The browser counts them from the synthetic rows.
    return tuple([replace(draw, reds=(1, 4, 8, 10, 12, 33)) if i % 4 == 0 else draw
                  for i, draw in enumerate(source)] for source in synthetic_pages())


def entry_response(request: httpx.Request) -> httpx.Response:
    """Independent proposals for public AI25 examples. No other task or retry is permitted."""
    payload = json.loads(request.content)
    assert [m["role"] for m in payload["messages"]] == ["system", "user"] and "tools" not in payload
    user = json.loads(payload["messages"][1]["content"])
    assert set(user) == {"clauses", "planning"}
    question = "".join(user["clauses"].values())

    def rule(kind, number, sources, targets=(0,)):
        return dict(kind=kind, targets=list(targets), values=[number], soft=False, sources=sources)

    if question == "三注蓝球原本都选04。想了想，只把中间那注换成13。三注红球都得带29。":
        proposal = dict(status="ready", count=3, periods=None, rules=[
            rule("keep_blue", 4, [1], [1, 3]), rule("keep_blue", 13, [1, 3], [2]),
            rule("keep_red", 29, [4]),
        ])
    elif question == "帮忙给我一注，红球固定05、19。刚才的19改为24，05照旧。蓝球排除05。":
        proposal = dict(status="ready", count=1, periods=None, rules=[
            rule("keep_red", 5, [2, 3]), rule("keep_red", 24, [2, 3]), rule("avoid_blue", 5, [4]),
        ])
    else:
        assert question == "来两注，按近18期看，红球每注奇数恰好占一半，蓝球别撞车。"
        return interpretation_response(request, replay=[])
    message = dict(role="assistant", content=json.dumps(proposal))
    return httpx.Response(200, json=dict(model="deepseek-flash", choices=[dict(message=message, finish_reason="stop")],
                                        usage=dict(prompt_tokens=880, completion_tokens=120)))


def reply_response(request: httpx.Request) -> httpx.Response:
    body = json.loads(json.loads(request.content)["messages"][1]["content"])
    pick = dict(reds=[30, 12, 10, 5, 4, 1], blue=1)
    # Only diagnosis and checked data may reach the UI or the archive.
    answer, candidate = {
        PICK: ("未承诺中奖或提高中奖率。", pick),
        "根据近20期给我一注双色球，考虑冷热搭配": ("红球和值为199。", pick),
        "参考近10期帮我挑一注双色球，考虑冷热搭配": ("参考搭配", dict(reds=[1, 1, 4, 5, 10, 12], blue=2)),
        "双色球怎么玩呢": ("保证中奖。", None),
        "请解释红球和值和跨度的区别，不要推荐号码": ("参考搭配", pick),
    }[body["question"]]
    message = dict(role="assistant", content=json.dumps(dict(answer=answer, candidate=candidate)))
    return httpx.Response(200, json=dict(model="deepseek-flash", choices=[dict(message=message, finish_reason="stop")],
                                        usage=dict(prompt_tokens=600, completion_tokens=100)))


async def agent_response(request: httpx.Request) -> httpx.Response:
    payload = json.loads(request.content)
    question = json.loads(payload["messages"][1]["content"])["question"]
    assert "agent_mode" not in request.content.decode() and "task_id" not in request.content.decode()
    if question == PICK:
        assert payload["max_tokens"] == 1024 and payload["thinking"]["type"] == "disabled"
        return respond(request)
    if question == "说明双色球的基本玩法。" * 120:
        assert payload["max_tokens"] == 4096 and payload["thinking"]["type"] == "enabled"
        answer = "每注包含六个不同的红球和一个蓝球。" * 35
    else:
        assert question == "双色球的奖级是怎么划分的？"
        assert payload["max_tokens"] == 2048 and payload["thinking"]["type"] == "disabled"
        await asyncio.sleep(1.8)
        answer = "停止后不应交付此卡。"
    return httpx.Response(200, json={
        "model": "deepseek-flash",
        "choices": [{"message": {"role": "assistant", "reasoning_content": "PRIVATE_REASONING",
                                  "content": json.dumps(dict(answer=answer, candidate=None), ensure_ascii=False)},
                     "finish_reason": "stop"}],
        "usage": {"prompt_tokens": 1500, "completion_tokens": 800},
    })


async def tools_response(request: httpx.Request) -> httpx.Response:
    payload = json.loads(request.content)
    messages = payload["messages"]
    user = json.loads(messages[1]["content"])
    names = [item["function"]["name"] for item in payload.get("tools", [])]
    assert not {"tool_task", "task_id", "agent_mode", "token", "issue"}.intersection(user)
    message = {"role": "assistant", "content": None, "reasoning_content": "PRIVATE_REASONING"}
    finish = "tool_calls"

    def call(name, arguments):
        message["tool_calls"] = [dict(index=0, type="function", id="call-" + name,
                                      function=dict(name=name, arguments=json.dumps(arguments)))]

    if len(messages) == 2:
        if "previous" in user:
            assert names == ["get_ticket_facts"]
            call("get_ticket_facts", {"ticket_ref": "A"})
        elif "上期" in user["question"]:
            assert set(names) == {"get_previous_draw", "generate_ticket"}
            call("get_previous_draw", {})
        else:
            assert names == ["generate_ticket"]
            call("generate_ticket", {"style": "random"})
    else:
        assert len(messages) == 4 and messages[3]["role"] == "tool"
        tool = messages[2]["tool_calls"][0]
        assert "index" not in tool
        assert messages[3]["tool_call_id"] == tool["id"]
        result = json.loads(messages[3]["content"])
        if tool["function"]["name"] == "get_previous_draw":
            assert names == ["generate_ticket"] and result["reds"] == [1, 4, 5, 10, 12, 33] and result["blue"] == 4
            call("generate_ticket", {"style": "balanced"})
        else:
            assert not names and result["candidate"] == user["previous"]["candidate"]
            assert result["checks"]["unchanged"] is True
            finish = "stop"
            answer = "换成红球 01。" if "别换号" in user["question"] else "原注是按条件筛选的，出现次数只供参考。"
            message.update(content=json.dumps(dict(answer=answer)))
    return httpx.Response(200, json={
        "model": "deepseek-flash", "choices": [{"message": message, "finish_reason": finish}],
        "usage": {"prompt_tokens": 600, "completion_tokens": 100},
    })


async def solve_response(request: httpx.Request) -> httpx.Response:
    payload = json.loads(request.content)
    messages = payload["messages"]
    scope = json.loads(messages[1]["content"])
    assert set(scope) == {"question", "count", "rules"}
    if len(messages) == 2:
        tool, = payload["tools"]
        assert tool["function"]["name"] == "generate_tickets"
        args = json.dumps(dict(count=scope["count"]))
        call = dict(index=0, type="function", id="group", function=dict(name="generate_tickets", arguments=args))
        message = dict(role="assistant", content=None, tool_calls=[call])
        finish = "tool_calls"
    else:
        assert len(messages) == 4 and "tools" not in payload and messages[-1]["tool_call_id"] == "group"
        result = json.loads(messages[-1]["content"])
        assert set(result) == {"tickets", "met"} and len(result["tickets"]) == scope["count"]
        assert len(result["met"]) == len(scope["rules"])
        answer = "建议改为蓝球 99。" if scope["count"] == 1 else "同时限制形态和重复程度，会缩小可选范围。"
        message = dict(role="assistant", content=json.dumps(dict(answer=answer)))
        finish = "stop"
    return httpx.Response(200, json=dict(model="deepseek-flash", choices=[dict(message=message, finish_reason=finish)],
                                        usage=dict(prompt_tokens=600, completion_tokens=100)))


async def history_response(request: httpx.Request) -> httpx.Response:
    payload = json.loads(request.content)
    messages = payload["messages"]
    scope = json.loads(messages[1]["content"])
    assert set(scope) == {"question", "metric", "color", "number", "recent", "baseline"}
    assert set(scope["recent"]) == {"from_issue", "to_issue"}
    draws = scope["metric"] == "draws"
    name = "get_draws" if draws else "compare_periods" if scope["baseline"] else "get_statistics"
    if len(messages) == 2:
        tool, = payload["tools"]
        assert tool["function"]["name"] == name
        args = {} if draws else {k: scope[k] for k in ("metric", "color", "number") if scope[k] is not None}
        call = dict(index=0, type="function", id="sample", function=dict(name=name, arguments=json.dumps(args)))
        message = dict(role="assistant", content=None, tool_calls=[call])
        finish = "tool_calls"
    else:
        assert len(messages) == 4 and "tools" not in payload and messages[-1]["tool_call_id"] == "sample"
        result = json.loads(messages[-1]["content"])
        assert bool(result.get("baseline")) == bool(scope["baseline"])
        assert ("draws" in result["recent"]) == draws
        if scope["number"]:
            assert isinstance(result["recent"]["red_omissions"], int)
        if scope["color"] == "blue":
            assert "red_counts" not in result["recent"]
        answer = "红球 08 必出" if scope["metric"] == "repeat" else "只看已核实的开奖，样本有限，不能预测下一期。"
        message = dict(role="assistant", content=json.dumps(dict(answer=answer)))
        finish = "stop"
    return httpx.Response(200, json=dict(model="deepseek-flash", choices=[dict(message=message, finish_reason=finish)],
                                        usage=dict(prompt_tokens=600, completion_tokens=100)))


async def plan_response(request: httpx.Request) -> httpx.Response:
    payload = json.loads(request.content)
    assert not any(name in str(payload) for name in ("set_id", "ticket_ids", "parent_revision", "token':"))
    user = json.loads(payload["messages"][1]["content"])
    if "tools" in payload or len(payload["messages"]) > 2:
        return await tools_response(request)
    if user.get("count"):
        assert user["count"] == 3
        content = dict(candidate=None, candidates=[dict(reds=[1, 4, 5, 10, 12, 33], blue=b) for b in (3, 7, 12)])
        if user["action"] == "ask":
            content["answer"] = "共三注参考。"
    else:
        assert user["editing"] and set(user["previous"]) == {"candidate", "answer"}
        old = user["previous"]["candidate"]
        assert user["required_reds"] == old["reds"] and old["blue"] != user["required_blue"]
        content = dict(answer="只修改了蓝球。", candidate=dict(reds=old["reds"], blue=user["required_blue"]))
    message = dict(role="assistant", content=json.dumps(content))
    return httpx.Response(200, json=dict(model="deepseek-flash", choices=[dict(message=message, finish_reason="stop")],
                                        usage=dict(prompt_tokens=600, completion_tokens=100)))


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--pg-bin", type=Path, required=True)
    parser.add_argument("--browser", choices=("chrome", "webkit"), required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--agent", action="store_true", help="Exercise AI04 modes and spending")
    mode.add_argument("--tools", action="store_true", help="Exercise AI05 ticket tools and read-only follow-ups")
    mode.add_argument("--plans", action="store_true", help="Exercise AI06 plan history and read-only recall")
    mode.add_argument("--history", action="store_true", help="Exercise AI07 read-only history and sample follow-ups")
    mode.add_argument("--solve", action="store_true", help="Exercise AI08 free solving and optional tool commentary")
    mode.add_argument("--revisions", action="store_true", help="Exercise AI09 free batch edits, undo and comparison")
    mode.add_argument("--replies", action="store_true", help="Exercise AI10 validation and read-only chart inspection")
    mode.add_argument("--journey", action="store_true", help="Exercise an AI11 local multi-turn journey with no model calls")
    mode.add_argument("--interpret", action="store_true", help="Exercise AI13–23 scoped corrections and approved local execution")
    mode.add_argument("--legacy-entry", action="store_true", help="Exercise the legacy assistant entry with AI25 off")
    mode.add_argument("--entry", action="store_true", help="Exercise AI25 ordinary submission through local verification")
    args = parser.parse_args()
    if not __debug__ or not (PUBLIC / "index.html").is_file():
        raise SystemExit("Enable assertions and build the live frontend first.")
    work = API / "var"
    work.mkdir(exist_ok=True)
    provider = plan_response if args.plans else tools_response if args.tools else agent_response if args.agent else respond
    if args.interpret:
        replay = []
        provider = partial(interpretation_response, replay=replay)
    if args.entry:
        provider = entry_response
    if args.history:
        provider = history_response
    if args.solve:
        provider = solve_response
    if args.replies:
        provider = reply_response
    with TemporaryDirectory(dir=work, prefix="check-questions-") as folder, socket.socket() as sock, offline(provider):
        sock.bind(("127.0.0.1", 0))
        origin = f"http://127.0.0.1:{sock.getsockname()[1]}"
        with personal_storage(args.pg_bin.resolve(), Path(folder) / "live", live=True) as storage:
            download = interpretation_draws if args.interpret else entry_draws if args.entry else synthetic_pages
            draws = DrawMonitor(storage.cluster, download=download)
            assert draws.check() and draws.status().verified_count == 100
            agent = (args.agent or args.tools or args.plans or args.history or args.solve or args.revisions
                     or args.replies or args.journey or args.interpret or args.legacy_entry or args.entry)
            assistant = personal_assistant(False, provider_fixture=True, live=agent)
            assert assistant.deepseek_budget.snapshot()["attempts"] == 0
            api = make_site(storage, origin, assistant, updates=draws, public=PUBLIC)
            marker = secrets.token_hex(16)

            @api.middleware("http")
            async def fixture(request, call_next):
                response = await call_next(request)
                if request.url.path == "/":
                    response.headers["X-Shicai-Offline"] = marker
                return response

            with running_site(api, sock):
                script = "scripts/check-agent-modes.mjs" if args.agent else "scripts/check-live-questions.mjs"
                if args.tools:
                    script = "scripts/check-agent-tools.mjs"
                if args.plans:
                    script = "scripts/check-agent-memory.mjs"
                if args.history:
                    script = "scripts/check-agent-history.mjs"
                if args.solve:
                    script = "scripts/check-agent-solve.mjs"
                if args.revisions:
                    script = "scripts/check-agent-revisions.mjs"
                if args.replies:
                    script = "scripts/check-agent-replies.mjs"
                if args.journey:
                    script = "scripts/check-agent-journey.mjs"
                if args.interpret:
                    script = "scripts/check-agent-interpret.mjs"
                if args.legacy_entry or args.entry:
                    script = "scripts/check-agent-entry.mjs"
                subprocess.run(["node", script, args.browser, origin, *(["legacy"] if args.legacy_entry else [])],
                               cwd=WEB, check=True, timeout=180, env={**os.environ, "SHICAI_L05_FIXTURE": marker})
                if args.interpret:
                    assert not replay
                    # A missing requirement now has a safe clarification
                    # receipt. Only malformed and swapped plans return 502.
                    reasons = api.state.assistant_report.snapshot()["http_process"]["reasons"]
                    assert reasons == {"PLAN_SCHEMA": 2, "PLAN_TARGET": 2}, reasons
            budget = assistant.deepseek_budget.snapshot()
            if args.revisions or args.journey or args.legacy_entry:
                assert budget["attempts"] == budget["success"] == 0
            elif args.entry:
                # Per viewport: one late response, then three successful interpretations.
                assert budget["attempts"] == budget["success"] == 8
                assert budget["pending"] == budget["held_micro_cny"] == 0
                assert budget["spending"]["day_estimated"] == 8 * (880 * 2 + 120 * 8)
            elif args.interpret:
                # Per viewport: 7 legacy calls (including the rejected partial
                # list), 1 immediate success, 2 repaired and 2 failed pairs,
                # 2 successful clarifications, 1 five-step plan, and two
                # omission pairs (one repaired and one still incomplete).
                # AI20 adds 2 immediate successes and 2 pairs (1 recovery).
                # AI21 adds 1 normalized success, 1 blocked action and 1 failed pair.
                # AI22 adds 1 contextual revision, 1 rejected interpretation
                # without repair consent, and 1 pair with a successful repair.
                # AI23 adds a failed pair using an earlier request's patch.
                assert budget["attempts"] == 78 and budget["success"] == 34
                assert budget["failed"] == 44 and budget["pending"] == budget["held_micro_cny"] == 0
                assert budget["spending"]["day_estimated"] == 78 * (880 * 2 + 120 * 8)
            elif args.replies:
                assert budget["attempts"] == 10 and budget["success"] == 4
            elif args.solve:
                assert budget["attempts"] == budget["success"] == 8
            elif args.history:
                assert budget["attempts"] == budget["success"] == 20
            elif args.plans:
                assert budget["attempts"] == budget["success"] == 12
            elif args.tools:
                assert budget["attempts"] == budget["success"] == 14
                assert budget["spending"]["day_estimated"] == 28000
            elif args.agent:
                assert budget["attempts"] == budget["success"] == 6
                assert budget["spending"]["day_estimated"] == 2 * (2000 + 9400 * 2)
            else:
                assert budget["success"] == 12 and budget["attempts"] == 14


if __name__ == "__main__":
    main()
