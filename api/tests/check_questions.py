"""Optional I08 live smoke check. Fixed synthetic questions only, one attempt per invocation."""

import argparse
import asyncio
import re
from uuid import uuid4

import httpx

from app.assistant_trial import options, trial_app
from app.deepseek_budget import DeepSeekBudget

CASES = {
    "pick": "能根据过去10期走势帮我生成一注双色球，并简要解释选择理由吗？",
    "count": "请告诉我最近10期红球02开出了几次，历史次数能预测下次结果吗？",
}


async def exercise(case: str) -> None:
    app = trial_app(options(["--enable", "--deepseek"]))
    origin = "http://127.0.0.1:8011"
    ledger = DeepSeekBudget()
    before = ledger.snapshot()
    if not before["can_reserve"] or before["pending"]:
        raise SystemExit("请先核对试用预算与未决回执。")
    locked = dict(reds=[8], blue=None) if case == "pick" else dict(reds=[], blue=None)
    draft = dict(locked=locked, pick=locked, excluded=dict(reds=[], blues=[5] if case == "pick" else []))
    request = dict(issue="2026142", generation=1, from_issue="2026132", to_issue="2026141",
                   draft_version=1, action="ask", draft=draft, message=CASES[case],
                   provider_consent="deepseek", question_consent=True)
    try:
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url=origin + "/api/v1/assistant/"
        ) as http:
            (await http.get("quota")).raise_for_status()
            reply = await http.post("suggest", json=request,
                                    headers={"Origin": origin, "Idempotency-Key": str(uuid4())})
            if reply.status_code != 200:
                raise SystemExit(f"请求未通过校验，HTTP {reply.status_code}。请核对回执。")
            result = reply.json()
            candidate = result["candidate"]
            if (result["action"] != "ask" or result["simulated"] or not result["explanation"]
                    or result["statistics"]["sample_size"] != 10 or result["statistics"]["red_counts"][1] != 5
                    or (case == "pick") != bool(candidate)
                    or (case == "count" and not re.search(r"(?<!\d)(?:5|五)\s*次", result["explanation"]))
                    or (candidate and (8 not in candidate["reds"] or candidate["blue"] == 5))):
                raise SystemExit("模型回答与固定测试用例不符。")
            print(case, candidate, result["explanation"])
    finally:
        print("Shared budget", ledger.snapshot())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--live", required=True, choices=CASES, help="Send one paid request with fixed sample data")
    asyncio.run(exercise(parser.parse_args().live))
