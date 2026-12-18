"""Tool-call messages for a single personal task. No tools are executed here."""

import json
import re
from collections.abc import Callable
from contextvars import ContextVar
from dataclasses import dataclass
from typing import get_args

from .assistant_models import ToolName
from .history_tools import HistoryName

# A task may be stopped between reservation and dispatch. Count only the steps
# that passed that boundary, even when the eventual response is lost.
sent_step: ContextVar[Callable[[int], None] | None] = ContextVar("sent_step", default=None)

_EXCLUSIVE = frozenset(get_args(HistoryName)) | {"generate_tickets"}
_LOCAL = frozenset(get_args(ToolName)) | _EXCLUSIVE


@dataclass(frozen=True, slots=True, repr=False)
class ToolCall:
    id: str
    name: str
    arguments: dict


@dataclass(frozen=True, slots=True, repr=False)
class AgentTurn:
    calls: tuple[ToolCall, ...]
    answer: str | None
    # Only for replaying this assistant turn in the current tool chain.
    # Never attach the message itself to a card, report or conversation.
    message: dict


def _unique(pairs: list[tuple[str, object]]) -> dict:
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError
    return obj


def _object(text: str, limit: int) -> dict:
    if type(text) is not str or len(text.encode("utf-8")) > limit:
        raise ValueError
    obj = json.loads(text, object_pairs_hook=_unique)
    if type(obj) is not dict:
        raise ValueError
    # Reject NaN, infinity and lone surrogate escapes before replay or use.
    json.dumps(obj, allow_nan=False, ensure_ascii=False).encode("utf-8")
    return obj


def _calls(items: list, allowed: frozenset[str], *, received: bool = False) -> tuple[ToolCall, ...]:
    if type(items) is not list or not 1 <= len(items) <= len(allowed):
        raise ValueError
    calls: list[ToolCall] = []
    for index, item in enumerate(items):
        # DeepSeek can include the position even on a non-streaming response.
        # Validate it here. Only the call id links a result to the next step.
        if received and type(item) is dict and "index" in item:
            if type(item["index"]) is not int or item["index"] != index:
                raise ValueError
            item = {k: v for k, v in item.items() if k != "index"}
        if type(item) is not dict or set(item) != {"type", "id", "function"} or item["type"] != "function":
            raise ValueError
        key, function = item["id"], item["function"]
        if (type(key) is not str or not re.fullmatch(r"[A-Za-z0-9._:-]{1,128}", key)
                or type(function) is not dict or set(function) != {"name", "arguments"}):
            raise ValueError
        name = function["name"]
        if (type(name) is not str or name not in allowed
                or any(key == call.id or name == call.name for call in calls)):
            raise ValueError
        calls.append(ToolCall(key, name, _object(function["arguments"], 1024)))
    return tuple(calls)


def check_messages(messages: list[dict], tools: list[dict], step: int, thinking: bool) -> frozenset[str]:
    """Only this task's fixed initial prompt and one complete tool round may leave."""
    if type(tools) is not list or len(tools) > len(_LOCAL) or (step == 1 and not tools):
        raise ValueError
    names = set()
    for tool in tools:
        if type(tool) is not dict or set(tool) != {"type", "function"} or tool["type"] != "function":
            raise ValueError
        function = tool["function"]
        if (type(function) is not dict or function["name"] not in _LOCAL or function["name"] in names
                or set(function) - {"name", "description", "parameters"}):
            raise ValueError
        names.add(function["name"])
    if names & _EXCLUSIVE and len(names) != 1:
        raise ValueError
    if type(messages) is not list or len(messages) < 2:
        raise ValueError
    for message, role in zip(messages, ("system", "user")):
        if (type(message) is not dict or set(message) != {"role", "content"} or message["role"] != role
                or type(message["content"]) is not str or not message["content"].strip()):
            raise ValueError
    if step == 1:
        if len(messages) != 2:
            raise ValueError
    else:
        if not 4 <= len(messages) <= 3 + len(_LOCAL):
            raise ValueError
        prior = messages[2]
        keys = {"role", "content", "tool_calls"}
        if thinking:
            keys.add("reasoning_content")
        if (type(prior) is not dict or set(prior) - keys or prior["role"] != "assistant"
                or prior["content"] is not None or type(prior.get("reasoning_content", "")) is not str):
            raise ValueError
        calls = _calls(prior["tool_calls"], _LOCAL)
        if any(call.name in _EXCLUSIVE for call in calls) and len(calls) != 1:
            raise ValueError
        # The only permitted second tool step is generation after reading
        # the preceding draw. Otherwise the second turn is explanation only.
        if names and (names != {"generate_ticket"} or [call.name for call in calls] != ["get_previous_draw"]):
            raise ValueError
        for call, result in zip(calls, messages[3:], strict=True):
            if (type(result) is not dict or set(result) != {"role", "tool_call_id", "content"}
                    or result["role"] != "tool" or result["tool_call_id"] != call.id
                    or type(result["content"]) is not str or not result["content"].strip()):
                raise ValueError
    return frozenset(names)


def parse_turn(response: dict, allowed: frozenset[str], thinking: bool) -> AgentTurn | None:
    """Validate an entire turn before exposing any of its calls to the executor."""
    try:
        choice, = response["choices"]
        msg = choice["message"]
        if (msg["role"] != "assistant" or msg.get("server_tool_calls") not in (None, [])
                or msg.get("function_call") is not None or msg.get("refusal")
                or (msg.get("content") is not None and type(msg["content"]) is not str)):
            return None
        if choice["finish_reason"] == "tool_calls":
            calls = _calls(msg["tool_calls"], allowed, received=True)
            # Discard model preambles and provider metadata. Thinking mode
            # must replay reasoning_content verbatim within this chain only.
            replay = {"role": "assistant", "content": None, "tool_calls": [
                {k: item[k] for k in ("type", "id", "function")} for item in msg["tool_calls"]
            ]}
            if thinking and msg.get("reasoning_content") is not None:
                text = msg["reasoning_content"]
                if type(text) is not str:
                    return None
                text.encode("utf-8")
                replay["reasoning_content"] = text
            return AgentTurn(calls, None, replay)
        if choice["finish_reason"] != "stop" or msg.get("tool_calls") not in (None, []):
            return None
        final = _object(msg["content"], 16 * 1024)
        if set(final) != {"answer"} or type(final["answer"]) is not str:
            return None
        answer = final["answer"]
        if not answer.strip() or len(answer) > 2000:
            return None
        return AgentTurn((), answer.strip(), {"role": "assistant", "content": msg["content"]})
    except (KeyError, AttributeError, TypeError, ValueError, RecursionError):
        return None
