"""I07-B opt-in trial and offline-only I08 questions and I09 follow-ups."""

import argparse
import json
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import httpx

from app import deepseek_budget
from app.assistant_trial import add_trial_options, validate_trial
from app.deepseek_budget import DeepSeekBudget
from app.deepseek_trial import _key, live_runtime
from tests import check_assistant, rehearse_assistant_operations, serve_account


PICK_ANSWER = "这注红球的奇数和偶数各有三个，仅供参考。"
RED_ANSWER = "已把红球03替换为09，其他号码保持不变。"


def follow_up(data: dict, ticket: dict) -> dict:
    # The transport may send exactly one selected reply. No proof, identifiers,
    # previous prompts or conversation records should reach even the mock.
    original = dict(reds=[1, 2, 3, 4, 5, 6], blue=1)
    changed = dict(reds=[1, 2, 4, 5, 6, 9], blue=1)
    question = data["question"]
    assert data["statistics"]["sample_size"] == 10
    if question == "把刚才的蓝球换成07，其他不变":
        assert data["previous"] == dict(answer=RED_ANSWER, candidate=changed)
        assert data["editing"] is True
        assert data["excluded_blues"] == [1]
        assert data["required_reds"] == changed["reds"] and data["required_blue"] == 7
        assert ticket == dict(changed, blue=7)
        return dict(answer="已换成蓝球07，六个红球都保留。", candidate=ticket)
    assert data["previous"] == dict(answer=PICK_ANSWER, candidate=original)
    if question == "为什么刚才选了红球03？":
        assert data["editing"] is False
        return dict(answer="红球03提供了一个小奇数，让红球奇偶数量均衡。", candidate=None)
    assert question == "把上一注的红球03换成09，其他保持不变"
    assert data["editing"] is True
    assert data["excluded_reds"] == [3]
    assert data["required_reds"] == changed["reds"] and data["required_blue"] == 1
    assert ticket == changed
    return dict(answer=RED_ANSWER, candidate=ticket)


def offline_response(request: httpx.Request) -> httpx.Response:
    payload = json.loads(request.content)
    assert [m["role"] for m in payload["messages"]] == ["system", "user"]
    data = json.loads(payload["messages"][1]["content"])
    assert data["action"] in ("complete", "ask")
    reds = set(data["required_reds"])
    for n in range(1, 34):
        if len(reds) < 6 and n not in data["excluded_reds"]:
            reds.add(n)
    blue = data["required_blue"] or next(n for n in range(1, 17) if n not in data["excluded_blues"])
    ticket = dict(reds=sorted(reds), blue=blue)
    if data["action"] == "ask":
        expected = {"action", "question", "statistics", "variant", "required_reds",
                    "required_blue", "excluded_reds", "excluded_blues"}
        if "previous" in data:
            expected.update(("previous", "editing"))
        assert set(data) == expected
        question = data["question"]
        size = data["statistics"]["sample_size"]
        if "previous" in data:
            answer = follow_up(data, ticket)
        elif question == "你可以根据过去10期中奖走势为我生成一期吗":
            assert size == 10
            answer = dict(answer=PICK_ANSWER, candidate=ticket)
        elif question == "为什么最近5期的频次不能预测下一期？":
            assert size == 5
            answer = dict(answer="每次开奖相互独立，过去的次数只描述历史。", candidate=None)
        else:
            assert question == "过去7期中出现次数多的球一定会再开吗？" and size == 7
            answer = dict(answer="短期内出现较多也不能保证再次开出。", candidate=None)
    else:
        answer = dict(statistics=data["statistics"], candidate=ticket)
    message = dict(role="assistant", content=json.dumps(answer))
    return httpx.Response(200, json=dict(
        model="deepseek-flash", choices=[dict(message=message, finish_reason="stop")],
        usage=dict(prompt_tokens=360, completion_tokens=145, prompt_cache_hit_tokens=0)))


@contextmanager
def offline(respond=offline_response):
    with TemporaryDirectory() as folder, (
        patch.object(deepseek_budget, "DB_PATH", Path(folder).resolve() / "offline.sqlite3")
    ), patch("app.deepseek_trial._key", return_value="offline-transport"), patch(
        "httpx.AsyncHTTPTransport", side_effect=lambda **_: httpx.MockTransport(respond)
    ):
        yield


def account_check(pg_bin: Path, browser: str, case: str):
    parser = argparse.ArgumentParser()
    add_trial_options(parser, account=True)
    flags = parser.parse_args(["--deepseek"])
    flags.conversations, flags.stage = True, "write"
    validate_trial(parser, flags)
    check = {"A13": "provider_check", "I08": "question_check", "I09": "follow_up_check"}[case]
    serve_account.run(pg_bin=pg_bin, port=0, check=None, **{check: browser}, **vars(flags))


def exercise(args):
    cases = {"A07": 2, "A13": 1, "A29": 1}
    if args.case in ("I08", "I09"):
        cases = {args.case: 14 if args.case == "I09" else 7}
    elif args.case:
        cases = {args.case: cases[args.case]}
    budget = DeepSeekBudget()
    before = budget.snapshot()
    required = sum(cases.values())
    if not before["can_reserve"] or before["remaining_attempts"] < required:
        raise SystemExit("试用次数或可用预算不足，已停止。")
    try:
        if "A07" in cases:
            check_assistant.run(args.pg_bin, args.browser, operations=True, provider=True)
        if "A13" in cases:
            account_check(args.pg_bin, args.browser, "A13")
        if "I08" in cases or "I09" in cases:
            check_assistant.run(args.pg_bin, args.browser, chat=True, provider=True, follow_ups="I09" in cases)
            account_check(args.pg_bin, args.browser, args.case)
        if "A29" in cases:
            result = rehearse_assistant_operations.rehearse(args.pg_bin, runtime=live_runtime())
            assert result["conversation_preserved"] and not result["simulated"]
            print("A29 OK: confirmed pick removed, other issue, favorite and assistant history preserved")
    finally:
        after = budget.snapshot()
        print(json.dumps({"live": args.live, "trial_total": after}, sort_keys=True))
    assert after["attempts"] - before["attempts"] == required
    assert after["success"] - before["success"] == required


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--pg-bin", type=Path, required=True)
    parser.add_argument("--browser", choices=("chrome", "webkit"), default="chrome")
    parser.add_argument("--case", choices=("A07", "A13", "A29", "I08", "I09"))
    parser.add_argument("--live", action="store_true", help="Send up to four paid requests with fixed test data")
    args = parser.parse_args()
    if not __debug__:
        parser.error("Assertions must be enabled")
    if args.live and args.case in ("I08", "I09"):
        parser.error(f"{args.case} is an offline-only exercise")
    if args.live:
        _key()  # Check prerequisites before creating a receipt database or starting a server.
        print("LIVE DeepSeek trial. Fixed test data only. Up to four paid attempts, no retries.", flush=True)
        exercise(args)
    else:
        print("OFFLINE trial. No API, real key or live ledger.", flush=True)
        with offline():
            exercise(args)
