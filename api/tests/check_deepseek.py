"""I07-B opt-in trial. Defaults to a fake HTTP transport and a disposable budget."""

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


def offline_response(request: httpx.Request) -> httpx.Response:
    payload = json.loads(request.content)
    data = json.loads(payload["messages"][1]["content"])
    assert data["action"] == "complete"
    reds = set(data["required_reds"])
    for n in range(1, 34):
        if len(reds) < 6 and n not in data["excluded_reds"]:
            reds.add(n)
    blue = data["required_blue"] or next(n for n in range(1, 17) if n not in data["excluded_blues"])
    answer = dict(statistics=data["statistics"], candidate=dict(reds=sorted(reds), blue=blue))
    message = dict(role="assistant", content=json.dumps(answer))
    return httpx.Response(200, json=dict(
        model="deepseek-flash", choices=[dict(message=message, finish_reason="stop")],
        usage=dict(prompt_tokens=360, completion_tokens=145, prompt_cache_hit_tokens=0)))


@contextmanager
def offline():
    with TemporaryDirectory() as folder, (
        patch.object(deepseek_budget, "DB_PATH", Path(folder).resolve() / "offline.sqlite3")
    ), patch("app.deepseek_trial._key", return_value="offline-transport"), patch(
        "httpx.AsyncHTTPTransport", side_effect=lambda **_: httpx.MockTransport(offline_response)
    ):
        yield


def account_check(pg_bin: Path, browser: str):
    parser = argparse.ArgumentParser()
    add_trial_options(parser, account=True)
    flags = parser.parse_args(["--deepseek"])
    flags.conversations, flags.stage = True, "write"
    validate_trial(parser, flags)
    serve_account.run(pg_bin=pg_bin, port=0, check=None, provider_check=browser, **vars(flags))


def exercise(args):
    cases = {"A07": 2, "A13": 1, "A29": 1}
    if args.case:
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
            account_check(args.pg_bin, args.browser)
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
    parser.add_argument("--case", choices=("A07", "A13", "A29"))
    parser.add_argument("--live", action="store_true", help="Send up to four paid requests with fixed test data")
    args = parser.parse_args()
    if not __debug__:
        parser.error("Assertions must be enabled")
    if args.live:
        _key()  # Check prerequisites before creating a receipt database or starting a server.
        print("LIVE DeepSeek trial. Fixed test data only. Up to four paid attempts, no retries.", flush=True)
        exercise(args)
    else:
        print("OFFLINE trial. No API, real key or live ledger.", flush=True)
        with offline():
            exercise(args)
