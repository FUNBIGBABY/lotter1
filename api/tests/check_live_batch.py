"""L06 multi-ticket browser checks. Only synthetic draws, private test storage and offline HTTP."""

import argparse
import json
import os
import secrets
import socket
import subprocess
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


def respond(request: httpx.Request) -> httpx.Response:
    messages = json.loads(request.content)["messages"]
    assert [m["role"] for m in messages] == ["system", "user"]
    body = json.loads(messages[1]["content"])
    action = body["action"]
    fields = {"action", "count", "statistics", "variant", "required_reds", "required_blue",
              "excluded_reds", "excluded_blues"}
    assert body["required_blue"] is None and body["excluded_blues"] == []
    assert body["statistics"]["sample_size"] in (9, 10, 20)
    if action == "ask":
        # One complete match with the sheet is deliberate. Neither the sheet nor
        # the learned rules should be sent to the model to detect this match.
        assert set(body) == fields | {"question", "analysis"}
        assert body["question"] == "根据最近20期走势推荐3注" and body["count"] == 3
        assert body["statistics"]["sample_size"] == 20
        assert body["required_reds"] == body["excluded_reds"] == []
        reply = dict(answer="这些搭配仅供参考，历史统计不能预测开奖结果。", candidate=None, candidates=[
            dict(reds=[1, 3, 6, 8, 14, 16], blue=7),
            dict(reds=[2, 7, 9, 18, 25, 32], blue=8),
            dict(reds=[4, 5, 13, 20, 22, 27], blue=10),
        ])
    else:
        assert set(body) == fields
        if action == "suggest":
            assert body["count"] == 3
            assert body["required_reds"] == [8] and body["excluded_reds"] == [16]
        else:
            # A temporary chat can use the selected red, but no saved preferences.
            assert action == "complete" and body["count"] == 5
            assert body["required_reds"] == [10] and body["excluded_reds"] == []
        red = body["required_reds"][0]
        candidates = [dict(reds=[1, 6, red, 11, 17, 26 + n], blue=2 + n) for n in range(body["count"])]
        reply = dict(candidate=None, candidates=candidates)
    return httpx.Response(200, json={
        "model": "deepseek-flash",
        "choices": [{"message": {"role": "assistant", "content": json.dumps(reply)}, "finish_reason": "stop"}],
        "usage": {"prompt_tokens": 600, "completion_tokens": 250, "prompt_cache_hit_tokens": 0},
    })


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--pg-bin", type=Path, required=True)
    parser.add_argument("--browser", choices=("chrome", "webkit"), required=True)
    args = parser.parse_args()
    if not __debug__ or PUBLIC.is_symlink() or not (PUBLIC / "index.html").is_file():
        raise SystemExit("Enable assertions and build the live frontend first.")
    work = API / "var"
    work.mkdir(exist_ok=True)
    with TemporaryDirectory(dir=work, prefix="check-batch-") as folder, socket.socket() as sock, offline(respond):
        sock.bind(("127.0.0.1", 0))
        origin = f"http://127.0.0.1:{sock.getsockname()[1]}"
        with personal_storage(args.pg_bin.resolve(), Path(folder) / "live", live=True) as storage:
            draws = DrawMonitor(storage.cluster, download=synthetic_pages)
            assert draws.check() and draws.status().verified_count == 100
            assistant = personal_assistant(False, provider_fixture=True)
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
                subprocess.run(["node", "scripts/check-live-batch.mjs", args.browser, origin],
                               cwd=WEB, check=True, timeout=180, env={**os.environ, "SHICAI_L06_FIXTURE": marker})
            budget = assistant.deepseek_budget.snapshot()
            assert budget["success"] == budget["attempts"] == 6


if __name__ == "__main__":
    main()
