"""L05 real-mode browser rehearsal with synthetic draws and an offline model only."""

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

PICK = "请根据最近20期中奖球预测最有可能的一注球"
EXPAND = "那换成近30期呢？"
EXPLAIN = "再详细解释一下"
FIRST = dict(answer="给你一注参考，历史样本不能预测下期开奖。",
             candidate=dict(reds=[1, 4, 5, 10, 12, 33], blue=2))
SECOND = dict(answer="这段已核实样本的红球平均和值为65，平均跨度为32。", candidate=None)
THIRD = dict(answer="跨度用最大红球号减去最小红球号，和值则是六个红球号的总和。", candidate=None)


def respond(request: httpx.Request) -> httpx.Response:
    """Check the independent arithmetic at the actual outbound HTTP boundary."""
    payload = json.loads(request.content)
    assert [m["role"] for m in payload["messages"]] == ["system", "user"]
    body = json.loads(payload["messages"][1]["content"])
    size, previous, answer = {
        PICK: (20, None, FIRST),
        EXPAND: (30, FIRST, SECOND),
        EXPLAIN: (30, SECOND, THIRD),
    }[body["question"]]
    fields = {"action", "question", "statistics", "analysis", "variant",
              "required_reds", "excluded_reds", "required_blue", "excluded_blues"}
    if previous:
        fields.update(("previous", "editing"))
        assert body["previous"] == previous and body["editing"] is False
    assert set(body) == fields and body["action"] == "ask"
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


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--pg-bin", type=Path, required=True)
    parser.add_argument("--browser", choices=("chrome", "webkit"), required=True)
    args = parser.parse_args()
    if not __debug__ or not (PUBLIC / "index.html").is_file():
        raise SystemExit("Enable assertions and build the live frontend first.")
    work = API / "var"
    work.mkdir(exist_ok=True)
    with TemporaryDirectory(dir=work, prefix="check-questions-") as folder, socket.socket() as sock, offline(respond):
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
                subprocess.run(["node", "scripts/check-live-questions.mjs", args.browser, origin],
                               cwd=WEB, check=True, timeout=180, env={**os.environ, "SHICAI_L05_FIXTURE": marker})
            budget = assistant.deepseek_budget.snapshot()
            assert budget["success"] == budget["attempts"] == 8


if __name__ == "__main__":
    main()
