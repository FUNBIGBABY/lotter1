"""I12. Exercise the actual assistant and metering through ASGI, offline unless --live."""

import argparse
import asyncio
import json
import re
import sys
from contextlib import redirect_stdout
from io import StringIO
from uuid import uuid4

import httpx

from app import deepseek_budget
from app.assistant_trial import options, switch_assistant, trial_app
from app.deepseek_budget import COMPLETION_RATE, PROMPT_RATE, RESERVE_MICRO_CNY, DeepSeekBudget
from app.deepseek_transport import MODEL
from tests.check_deepseek import offline
from tests.check_questions import CASES, exercise

ORIGIN = "http://127.0.0.1:8011"
STEPS = ("pick", "count", "follow", "explain", "replace")
TEST_PICK = {"reds": [2, 8, 13, 18, 23, 30], "blue": 9}
USAGE = dict(prompt_tokens=300, completion_tokens=60, prompt_cache_hit_tokens=100)


class CheckFailed(Exception):
    """Only emit fixed diagnostics, never request bodies, model text or secrets."""


def require(condition, name):
    if not condition:
        raise CheckFailed(name)


def response(answer, candidate):
    message = dict(role="assistant", content=json.dumps(dict(answer=answer, candidate=candidate)))
    return httpx.Response(200, json=dict(model=MODEL, usage=USAGE,
                                         choices=[dict(finish_reason="stop", message=message)]))


def fixture(request):
    message = json.loads(json.loads(request.content)["messages"][-1]["content"])
    require(message["statistics"]["sample_size"] == 10, "sample")
    if message["question"] == CASES["count"]:
        return response("红球02开出5次。历史统计不能预测下一期。", None)
    if message.get("editing"):
        return response("蓝球09换成06，其余号码不变。", TEST_PICK | {"blue": 6})
    if message.get("previous"):
        return response("红球08开出1次，本注保留了指定的号码。", None)
    return response("保留指定的红球，兼顾三个区间，仅供参考。", TEST_PICK)


def assess(step, result):
    """Check fixed reference facts independently of the free-form wording."""
    counts = result["statistics"]
    require(counts["sample_size"] == 10 and counts["red_counts"][1] == 5
            and counts["red_counts"][7] == 1 and sum(counts["red_counts"]) == 60
            and sum(counts["blue_counts"]) == 10, "sample")
    answer = result["explanation"]
    pick = result["candidate"]
    require(re.search(r"[\u4e00-\u9fff]", answer), "language")
    if step in ("count", "explain"):
        number, count = ("2", "[5五]") if step == "count" else ("8", "[1一]")
        require(pick is None and re.search(
            rf"红球\s*0?{number}(?!\d)[^。；\n]{{0,24}}(?<!\d){count}\s*次", answer
        ), "count")
        if step == "count":
            require(re.search(
                r"随机|独立|(?:不(?:能|会|代表|可|足以|意味着)|无法|并非)[^。；\n]{0,12}"
                r"(?:预测|推断|预示|保证|下[一期次]|未来|概率|结果)|(?:下期|未来|开奖|结果)[^。；\n]{0,8}无关",
                answer
            ), "uncertainty")
    else:
        require(pick is not None and len(pick["reds"]) == 6 and 8 in pick["reds"]
                and pick["blue"] != 5, "constraints")
        if step != "replace":
            require(len(answer.strip()) >= 8 and re.search(
                r"区间|分布|均衡|平衡|分散|搭配|组合|频|冷热|热号|冷号|走势|奇偶|大小|样本|历史|保留|锁定|避开|排除|随机",
                answer
            ), "reason")


def delta(before, after):
    keys = ("attempts", "success", "failed", "pending", "rejected", "prompt_tokens", "completion_tokens",
            "cached_tokens", "estimated_micro_cny", "held_micro_cny")
    change = {key: after[key] - before[key] for key in keys}
    require(change["estimated_micro_cny"] == (change["prompt_tokens"] * PROMPT_RATE
            + change["completion_tokens"] * COMPLETION_RATE), "cost")
    require(change["held_micro_cny"] == change["pending"] * RESERVE_MICRO_CNY, "reservation")
    require(change["attempts"] == sum(change[key] for key in ("success", "failed", "pending", "rejected")),
            "receipts")
    return change


async def quality():
    ledger = DeepSeekBudget()
    start = last = ledger.snapshot()
    require(start["can_reserve"] and not start["pending"] and start["remaining_attempts"] >= len(STEPS)
            and start["remaining_micro_cny"] >= len(STEPS) * RESERVE_MICRO_CNY, "preflight")
    results = []
    original = None

    def observe(step, result, elapsed):
        nonlocal last, original
        current = ledger.snapshot()
        change = delta(last, current)
        # Concurrent activity cannot be safely attributed to a fixed sample.
        require(change["attempts"] == change["success"] == 1 and not current["over_limit"], "concurrent_or_invalid")
        assess(step, result)
        if step == "follow":
            original = result["candidate"]
        if step == "replace":
            require(original and result["candidate"] == original | {"blue": 7 if original["blue"] == 6 else 6},
                    "replacement")
        results.append({"step": step, "elapsed_ms": elapsed, "estimated_micro_cny": change["estimated_micro_cny"]})
        last = current

    failure = None
    for case in ("pick", "count", "follow"):
        try:
            require(ledger.snapshot() == last, "concurrent_or_invalid")
            await exercise(case, observe=observe)
        except CheckFailed as exc:
            failure = str(exc)
        except (Exception, SystemExit):
            failure = "request_or_answer"
        if failure:
            break
    end = ledger.snapshot()
    change = delta(start, end)
    if not failure and (end != last or tuple(item["step"] for item in results) != STEPS):
        failure = "concurrent_or_invalid"
    return {"passed": failure is None, "failure": failure, "checks": results, "ledger_delta": change,
            "attempts_total": end["attempts"], "remaining_attempts": end["remaining_attempts"],
            "estimated_total_micro_cny": end["estimated_micro_cny"], "held_total_micro_cny": end["held_micro_cny"]}


async def recovery():
    # This exercise is never connected to a real provider. Use independent
    # in-memory daily counters and a separate disposable lifetime ledger.
    calls = []
    outcomes = iter(("auth", "balance", "bad_count", "timeout", "recovered"))

    def provider(_request):
        kind = next(outcomes)
        calls.append(kind)
        if kind == "auth":
            return httpx.Response(401)
        if kind == "balance":
            return httpx.Response(402)
        if kind == "bad_count":
            return response("红球02开出8次。", None)
        if kind == "timeout":
            raise httpx.ReadTimeout("offline")
        return response("红球02开出5次，历史次数不能预测下次结果。", None)

    empty = dict(reds=[], blue=None)
    question = dict(issue="2026142", generation=1, from_issue="2026132", to_issue="2026141",
                    draft_version=1, action="ask", message=CASES["count"], provider_consent="deepseek",
                    question_consent=True, context_id=str(uuid4()),
                    draft=dict(pick=empty, locked=empty, excluded=dict(reds=[], blues=[])))
    with offline(provider):
        app = trial_app(options(["--enable", "--deepseek"]))
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url=ORIGIN + "/api/v1/", headers={"Origin": ORIGIN},
        ) as http:
            async def send(status, code=None, key=None, data=question):
                reply = await http.post("assistant/suggest", json=data, headers={"Idempotency-Key": key or str(uuid4())})
                require(reply.status_code == status, code or "recovery")
                if code:
                    require(reply.json()["error"]["code"] == code, code)
                else:
                    assess("count", reply.json())

            async def quota(remaining, pending):
                state = (await http.get("assistant/quota")).json()
                require((state["remaining"], state["pending"]) == (remaining, pending), "daily_quota")

            await quota(3, 0)
            await send(422, "INVALID_QUERY", data=question | dict(question_consent=False))
            require(not calls, "consent")
            await send(503, "ASSISTANT_UNAVAILABLE")
            await send(503, "ASSISTANT_UNAVAILABLE")
            await send(502, "INVALID_SUGGESTION")
            await quota(3, 0)
            key = str(uuid4())
            await send(504, "ASSISTANT_TIMEOUT", key)
            await send(409, "REQUEST_UNCERTAIN", key)
            await quota(2, 1)
            await asyncio.to_thread(switch_assistant, app, False)
            await send(503, "ASSISTANT_DISABLED")
            require((await http.get("state")).json()["current_issue"]["code"] == question["issue"], "base_service")
            require(len(calls) == 4, "unexpected_retry")
            await asyncio.to_thread(switch_assistant, app, True)
            await send(200)
            await quota(1, 1)
            report = app.state.assistant_report.snapshot()
            daily, reasons = report["ledger"], report["http_process"]["reasons"]
            lifetime = DeepSeekBudget().snapshot()
            require(lifetime == report["deepseek_lifetime"] and lifetime["attempts"] == len(calls) == 5, "reopen")
            require((lifetime["success"], lifetime["rejected"], lifetime["failed"], lifetime["pending"]) ==
                    (1, 2, 1, 1), "settlements")
            require(lifetime["estimated_micro_cny"] == 2 * (300 * PROMPT_RATE + 60 * COMPLETION_RATE)
                    and lifetime["held_micro_cny"] == RESERVE_MICRO_CNY, "recovery_cost")
            require(daily["charged_units"] == 2 and daily["held_units"] == daily["uncertain"] == 1, "daily_cost")
            require(all(reasons.get(reason) == 1 for reason in (
                "PROVIDER_AUTH", "PROVIDER_BALANCE", "INVALID_SUGGESTION", "ASSISTANT_TIMEOUT",
                "DUPLICATE", "ASSISTANT_DISABLED",
            )), "failure_categories")
            return dict(passed=True, provider_calls=len(calls), reasons=reasons,
                        estimated_micro_cny=lifetime["estimated_micro_cny"], held_micro_cny=lifetime["held_micro_cny"])


async def run(*, live=False):
    # Suppress the paid startup banner in the intercepted offline runs. Keep
    # the actual live warning on stderr so stdout is always machine-readable.
    with redirect_stdout(StringIO()), offline(fixture):
        baseline = await quality()
    with redirect_stdout(StringIO()):
        report = {"offline_quality": baseline, "offline_recovery": await recovery()}
    require(baseline["passed"], "offline_quality")
    if live:
        # This project already has an initialized lifetime budget. A missing
        # ledger or marker needs reconciliation, not a new trial.
        path = deepseek_budget.DB_PATH
        require(path.is_file() and path.with_suffix(path.suffix + ".initialized").is_file(), "missing_ledger")
        with redirect_stdout(sys.stderr):
            report["live_quality"] = await quality()
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--live", action="store_true", help="Five fixed paid attempts at most. Stop on first failure.")
    args = parser.parse_args()
    try:
        summary = asyncio.run(run(live=args.live))
    except CheckFailed as problem:
        raise SystemExit(f"验收未通过，请核对账本和测试条件。检查项 {problem}。") from None
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    if args.live and not summary["live_quality"]["passed"]:
        raise SystemExit("已停止真实验收，请核实回执，不自动重试。")
