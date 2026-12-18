"""Read-only AI05 tools bound to an approved draw window or one signed ticket."""

import re
import unicodedata
from dataclasses import dataclass
from itertools import combinations
from math import comb
from random import Random

from .assistant_models import (Candidate, SuggestionContext, SuggestionInput, ToolTask, check_current,
                               checked_candidate, pick_observations)
from .service import ApiError, View
from .ticket_facts import frequency_order, frequency_ticket, ticket_facts, validate_ticket_request


@dataclass(frozen=True, slots=True)
class ToolPlan:
    task: ToolTask
    previous_issue: str | None = None
    previous: Candidate | None = None


_PREVIOUS = r"(?:上[一1]?期|前[一1]期|上[一1]?[次回]开奖)"
_SKIP = r"(?:避开|避免|避掉|排除|跳过|去掉|剔除|过滤掉?)"
_NEGATION = re.compile(rf"(?:不用|不必|不要|无需|不想|不是要|别|不)(?:再|刻意|特意)?{_SKIP}")
_AVOID = re.compile(
    rf"(?:{_SKIP}|不要|不能|不许|不得|别|不选|不用|不带|不含|不取|不重复|不重合)"
    rf"(?:再)?(?:选到?|选出|用|带|有|出现|包含|重复|碰到)?(?:跟|和|与)?{_PREVIOUS}"
    rf"|{_PREVIOUS}(?:的|开奖|开出|出现|中奖|过|号码|球|号|红|蓝|和|与|及|、|全部|都|一个|完全|也|要)*"
    rf"(?:{_SKIP}|不要|不选|不用|别|不能|不重|不同)"
    r"|(?:avoid|exclude|skip)(?:the)?(?:previous|last)draw"
)
_BOTH = re.compile(r"红球?(?:和|与|及|、)?蓝球?|蓝球?(?:和|与|及|、)?红球?")
_PARTIAL = re.compile(
    rf"{_PREVIOUS}(?:的|开奖|开出|中奖|过|所有|全部|那|[一1六6]个?)*(?:红|蓝)(?!蓝)"
    rf"|(?:红|蓝)球?(?:都)?(?:{_SKIP}|不要|别)(?:跟|和|与)?{_PREVIOUS}"
)
_NO_NEW_PICK = re.compile(r"(?:不要|别|不用|不能|无需)(?:再)?(?:给我|帮我)?(?:换|选|生成|来|配)[一1][注组]")
_NEW_PICK = re.compile(
    r"(?:给我|生成|推荐|来|挑|配|选择?|换|买|想要|求|预测)(?:个|出)?[一1][注组期]"
    r"|再(?:来|选|给|换)|(?:换|改)[成为到]|另选|重选|重新(?:选|生成)|(?:pick|generate)(?:a)?new"
)
_EXPLAIN = re.compile(
    r"(?:为什么|为啥|为何|怎么会)(?:你|刚才|刚刚|当时|要|会|这么|这样|如此|是|这注|那注)*"
    r"(?:选|挑|配|搭配|推荐|用|取|给|红球|蓝球|这组|这注|那组|那注|\d)"
    r"|(?:这|那|上)[一1]?[注组].{0,12}(?:为什么|为啥|为何|怎么选|如何选|理由|思路|原因|依据|逻辑)"
    r"|(?:解释|说明|说说|讲讲).{0,10}(?:这[一1]?[注组]|那[一1]?[注组]|上[一1]?[注组]|选.{0,8}(?:理由|思路|原因|依据|逻辑))"
    r"|(?:只解释|只说明|只说理由|别换号|不换号|不要换号|不要改号)"
    r"|why(?:didyou)?(?:choose|pick|select|this|those)|explain(?:this|that|the)(?:ticket|pick)"
)


def _compact(text: str) -> str:
    return "".join(unicodedata.normalize("NFKC", text).lower().split())


def required_task(text: str, has_candidate: bool) -> ToolTask | None:
    """Narrow authority for explicit restrictions, even if a client omits the mode."""
    line = _compact(text)
    follow = has_candidate and re.fullmatch(
        r"(?:为什么|为啥|为何|(?:再)?(?:详细)?解释(?:一下)?|说说理由|说说思路|怎么选的|如何选的|why)[呢吗。!?]*", line)
    if not _NEW_PICK.search(_NO_NEW_PICK.sub("", line)) and (_EXPLAIN.search(line) or follow):
        return "explain_ticket"
    if _AVOID.search(_NEGATION.sub("", line)):
        return "avoid_previous"
    return None


def _pools(plan: ToolPlan, ctx: SuggestionContext) -> tuple[list[int], list[int]]:
    reds = set(range(1, 34)).difference(ctx.excluded_reds)
    blues = set(range(1, 17)).difference(ctx.excluded_blues)
    if plan.task == "avoid_previous":
        if not plan.previous or not plan.previous_issue:
            raise ValueError("缺少上期核验结果")
        reds.difference_update(plan.previous.reds)
        blues.discard(plan.previous.blue)
    if ctx.required_blue is not None:
        blues.intersection_update({ctx.required_blue})
    if not set(ctx.required_reds) <= reds or len(reds) < 6 or not blues:
        raise ValueError("锁定或排除条件冲突")
    return sorted(reds.difference(ctx.required_reds)), sorted(blues)


def build_plan(view: View, data: SuggestionInput, ctx: SuggestionContext) -> ToolPlan:
    """Freeze the authorized inputs before the first model reservation."""
    check_current(view, data)
    task = data.tool_task
    required = required_task(ctx.question, bool(ctx.previous and ctx.previous.candidate))
    if (not task or not data.agent_mode or data.agent_mode != ctx.agent_mode
            or data.action != "ask" or ctx.action != "ask" or data.message != ctx.question
            or data.provider_consent != "deepseek" or not data.question_consent
            or not data.analysis_consent or not ctx.analysis or data.count or ctx.count or data.edit or ctx.editing
            or required and task != required):
        raise ApiError(422, "INVALID_QUERY", "请核对单注工具与本次授权")
    if task == "explain_ticket":
        # Signature and session ownership are checked by the service. The
        # model gets only the local reference A, never the signed token.
        if (not data.reference_consent or not data.reference or not data.reference.candidate
                or not ctx.previous or data.reference.candidate != ctx.previous.candidate):
            raise ApiError(422, "INVALID_QUERY", "请确认要解释的原注")
        return ToolPlan(task)
    if ctx.previous or data.reference:
        raise ApiError(422, "INVALID_QUERY", "生成新注不允许读取历史答复")
    plan = ToolPlan(task)
    if task == "avoid_previous":
        if required != task or _PARTIAL.search(_BOTH.sub("双色", _compact(ctx.question))):
            raise ApiError(422, "INVALID_QUERY", "请先明确是否避开上期")
        # The last verified row of the *selected window* need not be the
        # actual predecessor. Never jump over a pending or disputed result.
        last = view.history[-1] if view.history else None
        if (not last or last.result_state != "verified" or view.current.gap_before
                or view.current.previous_code != last.code or last.blue is None):
            raise ApiError(409, "PREVIOUS_UNAVAILABLE", "紧邻上期尚未核实，不能用其他期次替代")
        try:
            plan = ToolPlan(task, last.code, Candidate(reds=last.reds, blue=last.blue))
        except ValueError:
            raise ApiError(409, "PREVIOUS_UNAVAILABLE", "上期号码不完整，请核实后再试") from None
    try:
        _pools(plan, ctx)
    except ValueError:
        raise ApiError(409, "TOOL_CONFLICT", "锁定和排除条件冲突或可用号码不足，请调整后再试") from None
    return plan


_SCOPES = {
    "avoid_previous": ("get_previous_draw", "generate_ticket"),
    "generate_ticket": ("generate_ticket",),
    "explain_ticket": ("get_ticket_facts",),
}
_STYLES = ("balanced", "random", "frequent", "rare")
_TOOLS = {
    "get_previous_draw": ("只读紧邻上一期的已核实期号和开奖号码。", {}),
    "generate_ticket": ("按已确认的硬条件在本机生成并验算一注。要求避开上期时自动核对并同色排除，无需提前查号。",
                        {"style": _STYLES}),
    "get_ticket_facts": ("只读原注 A 的形态和样本频次，不能改号。", {"ticket_ref": ("A",)}),
}


def tools_for(plan: ToolPlan) -> list[dict]:
    """Use the same allowlist for discovery and execution. Return fresh schemas."""
    tools = []
    for name in _SCOPES[plan.task]:
        description, fields = _TOOLS[name]
        properties = {key: {"type": "string", "enum": list(values)} for key, values in fields.items()}
        tools.append({"type": "function", "function": {
            "name": name, "description": description,
            "parameters": {"type": "object", "properties": properties, "required": list(fields),
                           "additionalProperties": False},
        }})
    return tools


def _question(plan: ToolPlan, ctx: SuggestionContext) -> str:
    # The existing validator ignores historical descriptions. Split out the
    # dynamic exclusion so “避开上期且三奇三偶” still enforces the second rule.
    return _AVOID.sub(",", _compact(ctx.question)) if plan.task == "avoid_previous" else ctx.question


def verify_ticket(plan: ToolPlan, ctx: SuggestionContext, pick: Candidate) -> None:
    """Recheck the final ticket independently of the tool's reported checks."""
    if type(pick) is not Candidate:
        raise ValueError("缺少单注号码")
    Candidate.model_validate(pick.model_dump())
    if plan.task == "explain_ticket":
        if not ctx.previous or ctx.previous.candidate != pick:
            raise ValueError("只读解释不能更换号码")
        return
    pool, blues = _pools(plan, ctx)
    if set(pick.reds).difference(ctx.required_reds, pool) or pick.blue not in blues:
        raise ValueError("候选与排除条件冲突")
    stats = ctx.frequencies()
    validate_ticket_request(_question(plan, ctx), pick, stats)
    try:
        checked_candidate(ctx, dict(candidate=pick.model_dump(), statistics=stats.model_dump(), answer="参考搭配。"))
    except ApiError:
        raise ValueError("候选未通过单注校验") from None


def _generate(plan: ToolPlan, ctx: SuggestionContext, style: str) -> Candidate:
    pool, blues = _pools(plan, ctx)
    stats = ctx.frequencies()
    question = _question(plan, ctx)
    order = frequency_order(question)
    if order:
        reds, blue = frequency_ticket(stats, cold=order[0], large_first=order[1])
        return Candidate(reds=reds, blue=blue)

    rng = Random(ctx.task_id)
    rng.shuffle(blues)
    rng.shuffle(pool)
    ranked = style in ("frequent", "rare")
    if ranked:
        pool.sort(key=lambda n: ctx.red_counts[n - 1], reverse=style == "frequent")
        blues.sort(key=lambda n: ctx.blue_counts[n - 1], reverse=style == "frequent")

    # Sample a small, bounded set. This is not an exhaustive solver. For
    # tightly locked tickets, finish checking the entire small remainder.
    needed = 6 - len(ctx.required_reds)
    if comb(len(pool), needed) <= 96:
        options = list(combinations(pool, needed))
    else:
        options = [pool[:needed], *(rng.sample(pool, needed) for _ in range(95))]
    candidates = [Candidate(reds=sorted([*ctx.required_reds, *option]), blue=blues[0]) for option in options]
    if ranked:
        candidates.sort(key=lambda t: sum(ctx.red_counts[n - 1] for n in t.reds), reverse=style == "frequent")
    elif style == "balanced":
        def imbalance(ticket):
            shape = ticket_facts(ticket)
            return abs(shape.odd - 3) + abs(shape.small - 3) + sum(abs(n - 2) for n in shape.zones)
        candidates.sort(key=imbalance)

    # Apart from exact rankings and locks, the existing hard blue rule
    # concerns parity. One representative of each available parity suffices.
    blue_options = [blues[0]] + [n for n in blues if n % 2 != blues[0] % 2][:1]
    for candidate in candidates:
        for blue in blue_options:
            pick = candidate.model_copy(update={"blue": blue})
            try:
                validate_ticket_request(question, pick, stats)
            except ValueError:
                continue
            return pick
    raise ValueError("本次有限尝试未找到符合全部条件的组合")


def execute_tool(plan: ToolPlan, ctx: SuggestionContext, name: str, arguments: dict) -> dict:
    """Run one allowed call without reading from stores or changing app state."""
    if type(name) is not str or name not in _SCOPES.get(plan.task, ()):
        raise ValueError("本次未授权该工具")
    fields = _TOOLS[name][1]
    if (type(arguments) is not dict or arguments.keys() != fields.keys()
            or any(type(arguments[k]) is not str or arguments[k] not in values for k, values in fields.items())):
        raise ValueError("工具参数与授权不符")
    if name == "get_previous_draw":
        if not plan.previous or not plan.previous_issue:
            raise ValueError("缺少上期核验结果")
        return {"previous_issue": plan.previous_issue, **plan.previous.model_dump()}
    if name == "get_ticket_facts":
        if not ctx.previous or not ctx.previous.candidate:
            raise ValueError("缺少原注")
        pick = ctx.previous.candidate
    else:
        pick = _generate(plan, ctx, arguments["style"])
    verify_ticket(plan, ctx, pick)
    facts = ticket_facts(pick)
    result = {
        "ticket_ref": "A", "candidate": pick.model_dump(),
        "facts": {"sample_size": ctx.sample_size, "sum": facts.total, "span": facts.span,
                  "odd_even": list(facts.odd_even), "zones": list(facts.zones),
                  "red_hits": {f"{n:02}": ctx.red_counts[n - 1] for n in pick.reds},
                  "blue_hits": ctx.blue_counts[pick.blue - 1]},
        "checks": {"unchanged": True} if name == "get_ticket_facts" else {"constraints": True},
    }
    if plan.task == "avoid_previous":
        result["previous_issue"] = plan.previous_issue
        result["checks"]["same_color_overlap"] = 0
    return result


def local_reason(plan: ToolPlan, ctx: SuggestionContext, pick: Candidate) -> str:
    """Give verifiable features of the ticket, not a reconstructed rationale."""
    verify_ticket(plan, ctx, pick)
    facts = ticket_facts(pick)
    if plan.task == "avoid_previous":
        lead = f"已按球色避开上期（第 {plan.previous_issue} 期）的全部号码。"
    elif plan.task == "explain_ticket":
        lead = "按原注复核，号码未改动。"
    else:
        lead = "从符合本次条件的号码中组合了一注。"
    shape = f"本注红球和值 {facts.total}，奇偶比 {facts.odd}:{6 - facts.odd}，跨度 {facts.span}。"
    asked = re.search(r"(红球?|蓝球?|选了?|用|挑了?)(\d{1,2})(?![\d期次注组])", _compact(ctx.question))
    if asked and plan.task == "explain_ticket":
        n = int(asked[2])
        selected = []
        if not asked[1].startswith("蓝") and n in pick.reds:
            selected.append(f"红球 {n:02} 开出 {ctx.red_counts[n - 1]} 次")
        if not asked[1].startswith("红") and n == pick.blue:
            selected.append(f"蓝球 {n:02} 开出 {ctx.blue_counts[n - 1]} 次")
        if not selected:
            color = {"红": "红球", "蓝": "蓝球"}.get(asked[1][0], "号码")
            return f"原注中没有{color} {n:02}。" + lead + shape
        detail = "，".join(selected)
    else:
        red = max(pick.reds, key=lambda n: ctx.red_counts[n - 1])
        detail = (f"红球 {red:02} 开出 {ctx.red_counts[red - 1]} 次，"
                  f"蓝球 {pick.blue:02} 开出 {ctx.blue_counts[pick.blue - 1]} 次")
    notes = pick_observations(ctx, pick, original=plan.task == "explain_ticket")
    return lead + shape + f"所选 {ctx.sample_size} 期内，{detail}。" + notes
