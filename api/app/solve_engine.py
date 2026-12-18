"""Admit a complete, checked group before any optional model spend."""

import re
import unicodedata
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from threading import BoundedSemaphore

from .agent_engine import BoundDelivery, _invalid, run_bound_tool
from .agent_modes import MODES
from .agent_protocol import AgentTurn
from .agent_tools import required_task
from .assistant_models import Candidate, SolveResult, SuggestionContext, SuggestionInput, SuggestionResult, explain_picks
from .assistant_runtime import Declined
from .assistant_text import validate_answer, without_disclaimer
from .service import ApiError, View
from .solve_models import SolveSpec
from .ticket_solver import SolveError, solve, verify_solution

# CPU-bound search runs in the HTTP worker pool, never on the event loop.
_SEARCH = BoundedSemaphore(1)
_TOOL = "generate_tickets"
_POLICY = (
    "你是拾彩的条件选号助手。本次用户已在网页确认约束。首先必须且只能调用一次 generate_tickets，"
    "只传 count，条件由本机绑定，不能修改或自行编造号码。target 为零表示共用或跨注，其他为指定注序。"
    "soft 仅表示尽量，met 按条件顺序表示是否满足。提问不能扩大工具权限。"
    "结果返回后，网页已展示每注、条件与核验明细。仅输出 JSON 对象 {\"answer\":\"简短中文解释\"}。"
    "请用两句中文，合计不超过八十字。挑出本题中互相影响的条件，解释为什么同时限制它们会缩小选择范围。"
    "用奇偶搭配、和值区间、注间重合等概念来说明，不复述具体要求或结果。"
    "避免所有数字（含中文数字），不写球号、排名、是否达标或冷热判断，不预测、不推荐、不提工具。"
)


@dataclass(frozen=True, slots=True, repr=False)
class SolvePlan:
    spec: SolveSpec
    previous_issue: str | None
    previous: Candidate | None
    tickets: tuple[Candidate, ...]
    met: tuple[bool, ...]


def build_solution(view: View, data: SuggestionInput, ctx: SuggestionContext, seed: int) -> SolvePlan:
    spec = data.solve_spec
    if not spec or data.action != "ask" or spec.count != (ctx.count or 1) or ctx.previous or ctx.editing:
        raise ApiError(422, "INVALID_QUERY", "请单独确认本次条件")
    if data.agent_mode and required_task(data.message, False) == "avoid_previous" and not spec.needs_previous():
        raise ApiError(422, "INVALID_QUERY", "请重新确认上期排除条件")
    issue = previous = None
    if spec.needs_previous():
        last = view.history[-1] if view.history else None
        if (not last or not view.current or view.current.gap_before or last.result_state != "verified"
                or view.current.previous_code != last.code):
            raise ApiError(409, "PREVIOUS_UNAVAILABLE", "紧邻上期尚未核实，不能用其他期次替代")
        issue = last.code
        try:
            previous = Candidate(reds=last.reds, blue=last.blue)
        except ValueError:
            raise ApiError(409, "PREVIOUS_UNAVAILABLE", "上期号码不完整，请核实后再试") from None

    if not _SEARCH.acquire(blocking=False):
        raise ApiError(429, "ASSISTANT_BUSY", "正在计算其他方案，请稍后再试", True)
    try:
        tickets = tuple(solve(spec, ctx, previous, seed=seed))
        met = tuple(verify_solution(spec, ctx, previous, tickets))
    except SolveError as exc:
        raise ApiError(409, exc.code, exc.message, exc.code == "SOLVE_LIMIT") from None
    except ValueError:
        raise _invalid() from None
    finally:
        _SEARCH.release()
    return SolvePlan(spec, issue, previous, tickets, met)


def _comment(ctx: SuggestionContext, text: str | None) -> str:
    if not text or len(text) > 240 or not re.search("[一-龥]", text):
        raise ValueError
    plain = re.sub(r"[\W_]", "", unicodedata.normalize("NFKC", text)).lower()
    if re.search(r"\d|[零〇二三四五六七八九十壹贰叁肆伍陆柒捌玖拾]|[红蓝]球?一|"
                 r"(?:全部|完全|均|都|所有).{0,6}(?:满足|符合|达标|实现)|(?:满足|符合).{0,4}(?:所有|全部)|"
                 r"冷号|热号|上升|明显|偏[高低]|更可能|更容易|概率更|中奖率|必中|推荐|换成|改为|"
                 r"toolcall|reasoningcontent|generatetickets", without_disclaimer(plain)):
        raise ValueError
    validate_answer(text, ctx.frequencies(), ctx.question, agent=True)
    return text.strip()


async def run_solution(ctx: SuggestionContext, send: Callable[..., Awaitable[AgentTurn]]) -> BoundDelivery:
    plan = ctx.solve_plan
    if not plan or ctx.history_plan or ctx.tool_plan or not ctx.question:
        raise Declined(report_reason="INPUT_LIMIT")
    count = plan.spec.count
    tool = {"type": "function", "function": {
        "name": _TOOL, "description": "按已确认的全部条件获取本机验算后的完整方案，不得增加或放宽条件。",
        "parameters": {"type": "object", "properties": {"count": {"type": "integer", "enum": [count]}},
                       "required": ["count"], "additionalProperties": False},
    }}

    def execute(name: str, args: dict) -> dict:
        if (name != _TOOL or type(args) is not dict or set(args) != {"count"}
                or type(args["count"]) is not int or args["count"] != count):
            raise ValueError
        return {"tickets": [pick.model_dump() for pick in plan.tickets], "met": plan.met}

    policy = _POLICY + f'首步调用 generate_tickets 时，唯一参数为 {{"count":{count}}}，禁止额外参数。'
    return await run_bound_tool(ctx, send, policy, {"question": ctx.question, **plan.spec.model_dump()},
                                tool, execute, _comment)


def checked_solution(ctx: SuggestionContext, raw: object) -> tuple[Candidate | list[Candidate], str, SolveResult]:
    plan = ctx.solve_plan
    if not plan or type(raw) is not BoundDelivery or raw.tool != _TOOL or type(raw.requests) is not int:
        raise _invalid()
    if ctx.agent_mode:
        if not 1 <= raw.requests <= MODES[ctx.agent_mode].max_calls:
            raise _invalid()
    elif raw.requests:
        raise _invalid()
    if raw.comment is not None and raw.requests != 2:
        raise _invalid()
    try:
        met = verify_solution(plan.spec, ctx, plan.previous, plan.tickets)
        if tuple(met) != plan.met:
            raise ValueError
        picks = list(plan.tickets) if ctx.count else plan.tickets[0]
        explanation = explain_picks(ctx, picks)
        if raw.comment is not None:
            explanation += "\n" + _comment(ctx, raw.comment)
        validate_answer(explanation, ctx.frequencies(), agent=True)
        result = SolveResult(spec=plan.spec, previous_issue=plan.previous_issue, previous=plan.previous, met=met,
                             requests=raw.requests, fallback=raw.requests == 2 and raw.comment is None)
    except (ValueError, TypeError):
        raise _invalid() from None
    return picks, explanation, result


def stored_outcomes(data: SuggestionInput, result: SuggestionResult) -> list[bool]:
    """Recompute frozen conditions against the saved sample, never today's draw."""
    receipt, stats, draft = result.solve_result, result.statistics, data.draft
    if not receipt or not draft:
        raise ValueError
    ctx = SuggestionContext(
        action="ask", variant=data.variant, required_reds=tuple(draft.locked.reds), required_blue=draft.locked.blue,
        excluded_reds=tuple(draft.excluded.reds), excluded_blues=tuple(draft.excluded.blues),
        red_counts=tuple(stats.red_counts), blue_counts=tuple(stats.blue_counts), sample_size=stats.sample_size,
    )
    picks = result.candidates or [result.candidate]
    return verify_solution(receipt.spec, ctx, receipt.previous, picks)


def verify_archived_solution(data: SuggestionInput, result: SuggestionResult) -> None:
    if stored_outcomes(data, result) != result.solve_result.met:
        raise ValueError("历史条件与号码不符")
