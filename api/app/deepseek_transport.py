"""Opt-in DeepSeek trial transport. One fixed destination and one reservation per attempt."""

import asyncio
import json

import httpx

from .assistant_models import DrawFrequencies, SuggestionContext, checked_candidate
from .assistant_provider import MAX_REPLY_BYTES, ProviderReply, _encode, _request, _unique_object
from .assistant_runtime import Declined
from .deepseek_budget import MAX_COMPLETION_TOKENS, MAX_PROMPT_TOKENS, BudgetError, DeepSeekBudget
from .service import ApiError
from .sync_models import Exclusions, Selection, check_selection

URL = "https://api.deepseek.com/chat/completions"
MODEL = "deepseek-flash"
MAX_INPUT_BYTES = 1800
MAX_OUTPUT_TOKENS = MAX_COMPLETION_TOKENS
MAX_RESPONSE_BYTES = 16 * 1024
PROMPT = (
    '只输出一个 JSON 对象，仅含 statistics 和 candidate。逐项原样复制输入的 statistics，保留数组顺序。'
    '当 action 为 analyze 时 candidate 必须为 null。否则提供一组符合以下条件的号码，'
    'candidate 格式示例为 {"reds":[1,2,3,4,5,6],"blue":7}。'
    'reds 是 6 个严格升序、不重复的 1 至 33 整数，必须包含 required_reds，避开 excluded_reds。'
    'blue 是 1 至 16 的整数，避开 excluded_blues，若 required_blue 非空则必须选它。'
    '可按 variant 变化组合。不要预测、解释或添加其他字段。'
)


def _prepare(body: bytes, limit: int) -> tuple[SuggestionContext, bytes]:
    if (type(body) is not bytes or len(body) > MAX_INPUT_BYTES
            or type(limit) is not int or not 1 <= limit <= MAX_OUTPUT_TOKENS):
        raise ValueError
    data = json.loads(body.decode("utf-8"), object_pairs_hook=_unique_object)
    action, variant = data["action"], data.get("variant", 0)
    if action not in ("analyze", "complete", "suggest") or type(variant) is not int or not 0 <= variant <= 99:
        raise ValueError
    stats = DrawFrequencies.model_validate(data["statistics"])
    if (sum(stats.red_counts) != 6 * stats.sample_size or sum(stats.blue_counts) != stats.sample_size
            or max(stats.red_counts) > stats.sample_size or (action == "analyze" and not stats.sample_size)):
        raise ValueError
    required = Selection(reds=data.get("required_reds", []), blue=data.get("required_blue"))
    excluded = Exclusions(reds=data.get("excluded_reds", []), blues=data.get("excluded_blues", []))
    check_selection(required, required, excluded)
    ctx = SuggestionContext(action, variant, tuple(required.reds), required.blue, tuple(excluded.reds),
                            tuple(excluded.blues), stats.sample_size, tuple(stats.red_counts), tuple(stats.blue_counts))
    # Accept exactly the adapter's canonical payload. No text, identifiers,
    # extra fields or constraints attached to analysis-only requests.
    if body != _request(ctx):
        raise ValueError
    payload = _encode({
        "model": MODEL, "thinking": {"type": "disabled"}, "response_format": {"type": "json_object"},
        "max_tokens": limit, "stream": False,
        "messages": [{"role": "system", "content": PROMPT}, {"role": "user", "content": body.decode("utf-8")}],
    })
    if len(payload) > MAX_INPUT_BYTES:
        raise ValueError
    return ctx, payload


def _usage(response: dict) -> tuple[int, int, int]:
    if response.get("model") != MODEL:
        raise ValueError
    usage = response["usage"]
    prompt, completion = usage["prompt_tokens"], usage["completion_tokens"]
    details = usage.get("prompt_tokens_details") or {}
    cached = usage.get("prompt_cache_hit_tokens", details.get("cached_tokens", 0))
    if (any(type(n) is not int for n in (prompt, completion, cached))
            or prompt <= 0 or completion < 0 or not 0 <= cached <= prompt):
        raise ValueError
    for reported, expected in ((usage.get("total_tokens", prompt + completion), prompt + completion),
                               (usage.get("prompt_cache_miss_tokens", prompt - cached), prompt - cached),
                               (details.get("cached_tokens", cached), cached)):
        if type(reported) is not int or reported != expected:
            raise ValueError
    return prompt, completion, cached


def _validated(ctx: SuggestionContext, response: dict) -> bytes:
    try:
        choice, = response["choices"]
        message = choice["message"]
        if choice["finish_reason"] != "stop" or message["role"] != "assistant":
            return b""
        text = message["content"]
        if type(text) is not str or len(text.encode("utf-8")) > MAX_REPLY_BYTES:
            return b""
        candidate = checked_candidate(ctx, json.loads(text, object_pairs_hook=_unique_object))
    except (ApiError, KeyError, TypeError, ValueError, RecursionError):
        return b""
    # Rebuild the reply from trusted counts and validated integers only.
    return _encode({"statistics": ctx.frequencies().model_dump(),
                    "candidate": candidate.model_dump() if candidate else None})


class DeepSeekTransport:
    def __init__(self, key: str, budget: DeepSeekBudget):
        if type(key) is not str or not key or any(not 33 <= ord(c) <= 126 for c in key):
            raise ValueError("模型凭据无效")
        self._key = key
        self._budget = budget

    async def _post(self, payload: bytes) -> tuple[int, dict]:
        headers = {"Authorization": "Bearer " + self._key, "Content-Type": "application/json",
                   "Accept-Encoding": "identity"}
        transport = httpx.AsyncHTTPTransport(trust_env=False, retries=0)
        async with httpx.AsyncClient(transport=transport, trust_env=False, follow_redirects=False,
                                     timeout=httpx.Timeout(12, connect=4)) as client:
            async with client.stream("POST", URL, headers=headers, content=payload) as response:
                if response.status_code in (401, 402):
                    return response.status_code, {}
                if response.status_code != 200 or response.headers.get("content-encoding", "identity") != "identity":
                    raise ValueError
                raw = bytearray()
                async for chunk in response.aiter_bytes():
                    if len(raw) + len(chunk) > MAX_RESPONSE_BYTES:
                        raise ValueError
                    raw.extend(chunk)
                return 200, json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_object)

    async def __call__(self, body: bytes, *, max_output_tokens: int) -> ProviderReply:
        try:
            ctx, payload = _prepare(body, max_output_tokens)
        except (KeyError, TypeError, ValueError, RecursionError):
            reason = "INPUT_LIMIT"
        else:
            reason = None
            try:
                ticket = await asyncio.to_thread(self._budget.reserve)
            except BudgetError as exc:
                reason = "BUDGET_EXHAUSTED" if exc.code == "BUDGET_EXHAUSTED" else "QUOTA_UNAVAILABLE"
            except Exception:
                reason = "QUOTA_UNAVAILABLE"
        if reason:
            raise Declined(report_reason=reason)

        try:
            async with asyncio.timeout(20):
                status, response = await self._post(payload)
            if status in (401, 402):
                await asyncio.to_thread(self._budget.settle, ticket, status="rejected",
                                        prompt_tokens=0, completion_tokens=0, cached_tokens=0)
                failure = Declined(report_reason="PROVIDER_AUTH" if status == 401 else "PROVIDER_BALANCE")
            else:
                prompt, completion, cached = _usage(response)
                valid_size = prompt <= MAX_PROMPT_TOKENS and 0 < completion <= max_output_tokens
                result = _validated(ctx, response) if valid_size else b""
                await asyncio.to_thread(self._budget.settle, ticket, status="success" if result else "failed",
                                        prompt_tokens=prompt, completion_tokens=completion, cached_tokens=cached)
                return ProviderReply(body=result, output_tokens=completion)
        except (TimeoutError, httpx.TimeoutException):
            failure = TimeoutError()
        except Exception:
            failure = RuntimeError("模型调用未能确认")
        # Never chain transport details, including provider errors and HTTP headers.
        # Cancellation propagates without settling an unconfirmed request.
        raise failure
