"""Bounded JSON exchange for the loopback simulator, trial and personal assistant."""

import json
from dataclasses import dataclass
from typing import Protocol

from .agent_modes import MODES, AgentMode
from .assistant_models import ExpectedOutput, MockAdapter, RejectedReply, SuggestionContext
from .assistant_runtime import Declined
from .intent_plan import PlanContext, checked_plan

SCENARIOS = MockAdapter.scenarios
DEFAULT_INPUT_BYTES = 1024
QUESTION_INPUT_BYTES = 1536
DEFAULT_OUTPUT_TOKENS = 512
MAX_REPLY_BYTES = 4096
# Even 2,000 JSON-escaped supplementary characters fit before normalization.
AGENT_REPLY_BYTES = 32 * 1024


def validate_limits(max_input_bytes: int, max_output_tokens: int) -> None:
    if type(max_input_bytes) is not int or not 1 <= max_input_bytes <= 4096:
        raise ValueError("单次输入须限制在 1 至 4096 字节")
    if type(max_output_tokens) is not int or not 1 <= max_output_tokens <= 2048:
        raise ValueError("单次输出须限制在 1 至 2048 个 token")


@dataclass(frozen=True, slots=True, repr=False)
class ProviderReply:
    body: bytes | RejectedReply
    output_tokens: int


class Transport(Protocol):
    async def __call__(self, body: bytes, *, max_output_tokens: int, agent_mode: AgentMode | None = None,
                       task_id: str | None = None, expected_output: ExpectedOutput | None = None) -> ProviderReply:
        """Local dispatch metadata must never become part of the provider message."""
        ...


def _encode(payload: dict) -> bytes:
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")


def _request(context: SuggestionContext) -> bytes:
    # Explicit allowlist even if the internal context gains more fields.
    payload = {"action": context.action, "statistics": context.frequencies().model_dump()}
    if context.action != "analyze":
        payload.update(variant=context.variant, required_reds=context.required_reds,
                       required_blue=context.required_blue, excluded_reds=context.excluded_reds,
                       excluded_blues=context.excluded_blues)
        if context.count is not None:
            payload["count"] = context.count
    if context.action == "ask":
        payload["question"] = context.question
        if context.analysis is not None:
            payload["analysis"] = context.analysis.model_dump()
        if context.previous is not None:
            payload["previous"] = context.previous.model_dump(include={"answer", "candidate"})
            payload["editing"] = context.editing
    return _encode(payload)


def _unique_object(pairs: list[tuple[str, object]]) -> dict:
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("重复字段")
    return result


class ProviderAdapter:
    def __init__(self, transport: Transport, *, max_input_bytes: int | None = None,
                 max_output_tokens: int = DEFAULT_OUTPUT_TOKENS):
        self._input_limit = DEFAULT_INPUT_BYTES if max_input_bytes is None else max_input_bytes
        self._question_limit = QUESTION_INPUT_BYTES if max_input_bytes is None else max_input_bytes
        validate_limits(self._input_limit, max_output_tokens)
        self._send = transport
        self._output_limit = max_output_tokens

    async def generate(self, context: SuggestionContext | PlanContext) -> object:
        if isinstance(context, PlanContext):
            interpret = getattr(self._send, "interpret_plan", None)
            if not callable(interpret):
                raise Declined(report_reason="INPUT_LIMIT")
            return checked_plan(await interpret(context), context.message, context.check)
        mode = context.agent_mode
        if (mode is None) != (context.task_id is None):
            raise Declined(report_reason="INPUT_LIMIT")
        if context.tool_plan or context.history_plan or context.solve_plan:
            agent_turn = getattr(self._send, "agent_turn", None)
            if not callable(agent_turn):
                raise Declined(report_reason="INPUT_LIMIT")
            if context.solve_plan:
                from .solve_engine import run_solution
                return await run_solution(context, agent_turn)
            if context.history_plan:
                from .history_engine import run_history
                return await run_history(context, agent_turn)
            from .agent_engine import run_task
            return await run_task(context, agent_turn, _request(context))
        body = _request(context)
        if mode is None:
            if len(body) > (self._question_limit if context.action == "ask" else self._input_limit):
                raise Declined(report_reason="INPUT_LIMIT")
            output_limit, reply_limit = self._output_limit, MAX_REPLY_BYTES
            reply = await self._send(body, max_output_tokens=output_limit)
        else:
            if type(mode) is not str or mode not in MODES or len(body) > MODES[mode].prompt_tokens:
                raise Declined(report_reason="INPUT_LIMIT")
            output_limit, reply_limit = MODES[mode].output_tokens, AGENT_REPLY_BYTES
            reply = await self._send(body, max_output_tokens=output_limit, agent_mode=mode, task_id=context.task_id,
                                     expected_output=context.expected_output)
        # A completed but invalid reply can still incur a cost. Return
        # invalid data for checked_candidate instead of reporting a refusal.
        if (type(reply) is not ProviderReply or type(reply.output_tokens) is not int
                or not 1 <= reply.output_tokens <= output_limit):
            return None
        if mode and isinstance(reply.body, RejectedReply):
            return reply.body
        if type(reply.body) is not bytes or len(reply.body) > reply_limit:
            return None
        try:
            decoded = json.loads(reply.body.decode("utf-8"), object_pairs_hook=_unique_object)
            return decoded if type(decoded) is dict else None
        except (ValueError, RecursionError):
            return None


def local_adapter(scenario: str = "ok", *, max_input_bytes: int = DEFAULT_INPUT_BYTES,
                  max_output_tokens: int = DEFAULT_OUTPUT_TOKENS) -> ProviderAdapter:
    fixture = MockAdapter(scenario)

    async def simulate(body: bytes, *, max_output_tokens: int, agent_mode: AgentMode | None = None,
                       task_id: str | None = None, expected_output: ExpectedOutput | None = None) -> ProviderReply:
        if agent_mode is not None or task_id is not None or expected_output is not None:
            raise Declined("Offline simulation does not support paid modes")
        # Reconstruct the fixture input exclusively from the serialized request.
        data = json.loads(body)
        if data["action"] == "ask":
            raise Declined("Offline simulation does not support questions")
        stats = data["statistics"]
        context = SuggestionContext(
            action=data["action"], variant=data.get("variant", 0),
            required_reds=tuple(data.get("required_reds", ())), required_blue=data.get("required_blue"),
            excluded_reds=tuple(data.get("excluded_reds", ())), excluded_blues=tuple(data.get("excluded_blues", ())),
            sample_size=stats["sample_size"], red_counts=tuple(stats["red_counts"]),
            blue_counts=tuple(stats["blue_counts"]), count=data.get("count"),
        )
        # Offline convention only: one synthetic token per UTF-8 byte.
        encoded = _encode(await fixture.generate(context))[:max_output_tokens]
        return ProviderReply(body=encoded, output_tokens=len(encoded))

    return ProviderAdapter(simulate, max_input_bytes=max_input_bytes, max_output_tokens=max_output_tokens)
