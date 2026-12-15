"""Optional I08/I09/L05 live smoke checks. Fixed sample inputs, no automatic retries."""

import argparse
import asyncio
import re
from time import perf_counter
from uuid import uuid4

import httpx

from app.assistant_trial import options, trial_app
from app.deepseek_budget import DeepSeekBudget

CASES = {
    "pick": "能根据过去10期走势帮我生成一注双色球，并简要解释选择理由吗？",
    "count": "请告诉我最近10期红球02开出了几次，历史次数能预测下次结果吗？",
    "follow": "请选一注双色球，简单说明搭配思路，不用列统计次数。",
    "analysis": "请根据最近20期中奖球预测最有可能的一注球",
}


async def ask(http, request, step, observe, *, size=10):
    started = perf_counter()
    reply = await http.post("suggest", json=request, headers={"Idempotency-Key": str(uuid4())})
    elapsed = round((perf_counter() - started) * 1000, 2)
    if reply.status_code != 200:
        raise SystemExit(f"请求未通过校验，HTTP {reply.status_code}。请核对回执。")
    result = reply.json()
    if (result["action"] != "ask" or result["simulated"] or not result["explanation"]
            or result["statistics"]["sample_size"] != size or (size == 10 and result["statistics"]["red_counts"][1] != 5)):
        raise SystemExit("模型回答与固定测试用例不符。")
    if observe is None:
        print(result["candidate"], result["explanation"])
    else:
        observe(step, result, elapsed)
    return result


async def exercise(case: str, *, observe=None) -> None:
    app = trial_app(options(["--enable", "--deepseek"]))
    origin = "http://127.0.0.1:8011"
    ledger = DeepSeekBudget()
    before = ledger.snapshot()
    attempts = {"follow": 3, "analysis": 2}.get(case, 1)
    if not before["can_reserve"] or before["pending"] or before["remaining_attempts"] < attempts:
        raise SystemExit("请先核对试用预算与未决回执。")
    picking = case in ("pick", "follow")
    locked = dict(reds=[8] if picking else [], blue=None)
    draft = dict(locked=locked, pick=locked, excluded=dict(reds=[], blues=[5] if picking else []))
    request = dict(issue="2026142", generation=1, from_issue="2026132", to_issue="2026141",
                   draft_version=1, action="ask", draft=draft, message=CASES[case],
                   provider_consent="deepseek", question_consent=True, context_id=str(uuid4()))
    try:
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url=origin + "/api/v1/assistant/"
        ) as http:
            http.headers["Origin"] = origin
            (await http.get("quota")).raise_for_status()
            if case == "analysis":
                first = request | dict(from_issue="2026122", analysis_consent=True)
                pick = await ask(http, first, case, observe, size=20)
                if not pick["candidate"] or not pick["reference"]:
                    raise SystemExit("未获得可引用的参考号码，停止后续检查。")
                follow = first | dict(from_issue="2026112", reference=pick["reference"], reference_consent=True,
                                      message="那换成近30期呢？请只说明红球平均和值和平均跨度，各保留一位小数，不要选号。")
                facts = await ask(http, follow, "verify", observe, size=30)
                if facts["candidate"] or not all(re.search(rf"(?<!\d){re.escape(value)}(?!\d)", facts["explanation"])
                                                for value in ("95.5", "24.7")):
                    raise SystemExit("两项均值与固定的 30 期样本不符。")
                return
            result = await ask(http, request, case, observe)
            candidate = result["candidate"]
            if (picking != bool(candidate)
                    or (case == "count" and not re.search(r"(?<!\d)(?:5|五)\s*次", result["explanation"]))
                    or (candidate and (8 not in candidate["reds"] or candidate["blue"] == 5))):
                raise SystemExit("模型回答与固定测试用例不符。")
            if case == "follow":
                linked = request | dict(reference=result["reference"], reference_consent=True)
                why = await ask(http, linked | dict(message="上一注为什么这样搭配？红球08开出几次？只解释，不要再选号。"),
                                "explain", observe)
                if why["candidate"] is not None or not re.search(r"红球\s*0?8[^。]{0,16}(?<!\d)[1一]\s*次", why["explanation"]):
                    raise SystemExit("请核对追问回复中的红球 08 次数和候选。")
                target = 7 if candidate["blue"] == 6 else 6
                edit = dict(color="blue", remove=candidate["blue"], replace_with=target)
                changed = await ask(http, linked | dict(edit=edit, message=f"把上一注的蓝球换成{target:02}，红球不变。"),
                                    "replace", observe)
                if changed["candidate"] != candidate | dict(blue=target):
                    raise SystemExit("替换结果不符。")
    finally:
        if observe is None:
            print("Shared budget", ledger.snapshot())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--live", required=True, choices=CASES, help="Up to two paid attempts for analysis, three for follow, one otherwise")
    asyncio.run(exercise(parser.parse_args().live))
