"""Server-owned limits for the private draw site. Money is in millionths of a yuan."""

from collections.abc import Awaitable, Callable
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Literal

from .deepseek_budget import COMPLETION_RATE, PROMPT_RATE

AgentMode = Literal["quick", "smart", "deep"]

# The active request can stop while SQLite is busy. Keep its disconnect probe
# local to the task and out of the model input and persisted history.
disconnected: ContextVar[Callable[[], Awaitable[bool]] | None] = ContextVar("disconnected", default=None)


@dataclass(frozen=True, slots=True)
class Mode:
    prompt_tokens: int
    output_tokens: int
    timeout_seconds: int
    thinking: bool
    max_calls: int
    task_micro_cny: int

    @property
    def reserve_micro_cny(self) -> int:
        return self.prompt_tokens * PROMPT_RATE + self.output_tokens * COMPLETION_RATE


# The single-response endpoint dispatches once. A second step is only for a
# separately authorized tool result, never for retrying a failed call.
MODES: dict[AgentMode, Mode] = {
    "quick": Mode(4096, 1024, 30, False, 1, 100_000),
    "smart": Mode(8192, 2048, 30, False, 2, 100_000),
    "deep": Mode(12288, 4096, 90, True, 2, 300_000),
}
