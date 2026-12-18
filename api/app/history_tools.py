"""Read-only AI07 history tools bound to the confirmed draw windows."""

from dataclasses import dataclass
from typing import TYPE_CHECKING, Annotated, Literal, Self

from pydantic import Field, field_validator, model_validator

from .models import MAX_HISTORY, Blue, Code, Issue, Model, Red
from .service import ApiError, View

if TYPE_CHECKING:
    from .assistant_models import SuggestionInput

HistoryName = Literal["get_draws", "get_statistics", "compare_periods"]
Count = Annotated[int, Field(ge=0, le=MAX_HISTORY)]


class HistoryRange(Model):
    from_issue: Code
    to_issue: Code


class HistoryQuery(Model):
    metric: Literal["frequency", "omission", "repeat", "overview", "draws"]
    color: Literal["red", "blue", "both"]
    number: Red | None
    baseline: HistoryRange | None

    @model_validator(mode="after")
    def check_scope(self) -> Self:
        if self.number is not None and (
            self.metric not in ("frequency", "omission") or self.color == "both"
            or (self.color == "blue" and self.number > 16)
        ):
            raise ValueError("单号查询请选择对应球色及有效的频次或遗漏号码")
        if self.metric == "draws" and (self.color != "both" or self.baseline is not None):
            raise ValueError("开奖号码只能查询单段完整结果")
        return self


class HistoryDraw(Model):
    code: Code
    reds: list[Red] = Field(min_length=6, max_length=6)
    blue: Blue

    @model_validator(mode="after")
    def check_order(self) -> Self:
        if self.reds != sorted(set(self.reds)):
            raise ValueError("红球应为严格升序且不重复")
        return self


class HistoryWindow(HistoryRange):
    verified: int = Field(ge=1, le=MAX_HISTORY)
    skipped: Count
    gaps: Count
    suffix: Count
    red_counts: list[Count] = Field(min_length=33, max_length=33)
    blue_counts: list[Count] = Field(min_length=16, max_length=16)
    red_omissions: list[Count | None] = Field(min_length=33, max_length=33)
    blue_omissions: list[Count | None] = Field(min_length=16, max_length=16)
    red_repeat: Count
    blue_repeat: Count
    comparable: Count
    draws: list[HistoryDraw] = Field(max_length=5)

    @model_validator(mode="after")
    def check_summary(self) -> Self:
        rows = self.verified + self.skipped
        if (rows > MAX_HISTORY or (self.from_issue == self.to_issue) != (rows == 1)
                or self.gaps >= rows or self.suffix > self.verified
                or not self.suffix and not self.skipped
                or not self.gaps and not self.skipped and self.suffix != rows
                or self.comparable < self.suffix - 1 or self.comparable >= self.verified
                or self.comparable + self.gaps >= rows
                or max(self.red_repeat, self.blue_repeat) > self.comparable):
            raise ValueError("核实期数、缺口或相邻期对统计不符")
        for counts, omissions, size in (
            (self.red_counts, self.red_omissions, 6), (self.blue_counts, self.blue_omissions, 1),
        ):
            if (sum(counts) != self.verified * size or max(counts) > self.verified
                    or omissions.count(0) != (size if self.suffix else 0)):
                raise ValueError("各球统计与核实期数不符")
            for count, omission in zip(counts, omissions):
                if (omission is None) != (self.suffix == 0) or (
                    omission is not None and (omission > self.suffix or count + omission > self.verified
                                              or (not count and omission < self.suffix))
                ):
                    raise ValueError("遗漏与末端连续期数不符")
        if self.draws:
            codes = [draw.code for draw in self.draws]
            if (self.skipped or len(codes) != rows or len(set(codes)) != rows
                    or codes[0] != self.from_issue or codes[-1] != self.to_issue
                    or self.red_counts != [sum(n in d.reds for d in self.draws) for n in range(1, 34)]
                    or self.blue_counts != [sum(n == d.blue for d in self.draws) for n in range(1, 17)]):
                raise ValueError("逐期开奖与汇总范围不符")
        return self


class HistoryResult(Model):
    query: HistoryQuery
    recent: HistoryWindow
    baseline: HistoryWindow | None
    boundary_gap: bool
    tools: list[HistoryName] = Field(min_length=1, max_length=1)
    requests: Literal[1, 2]
    fallback: bool

    @field_validator("requests", mode="before")
    @classmethod
    def integer_requests(cls, value):
        if type(value) is not int:
            raise ValueError("请求数须为整数")
        return value

    @model_validator(mode="after")
    def check_scope(self) -> Self:
        ref, base = self.query.baseline, self.baseline
        if ((not self.fallback and self.requests != 2) or self.tools != [_name(self.query)]
                or (self.query.metric == "draws") != bool(self.recent.draws)
                or bool(ref) != bool(base) or (self.boundary_gap and not base)):
            raise ValueError("历史工具记录与确认范围不符")
        if ref and base:
            newer = self.recent
            nested = base.to_issue == newer.to_issue
            if (base.draws or (base.from_issue, base.to_issue) != (ref.from_issue, ref.to_issue)
                    or base.from_issue == newer.from_issue
                    or nested and (self.boundary_gap or base.verified < newer.verified
                                   or base.verified + base.skipped <= newer.verified + newer.skipped)
                    or not nested and (base.to_issue == newer.from_issue or base.from_issue == newer.to_issue
                                       or newer.verified + newer.skipped + base.verified + base.skipped > MAX_HISTORY)):
                raise ValueError("基准段与确认范围不符")
        return self


@dataclass(frozen=True, slots=True)
class HistoryPlan:
    query: HistoryQuery
    recent: HistoryWindow
    baseline: HistoryWindow | None
    boundary_gap: bool


def _gap(older: Issue, newer: Issue) -> bool:
    return newer.gap_before or newer.previous_code != older.code


def _window(rows: list[Issue], disclose_draws: bool) -> HistoryWindow:
    if disclose_draws and len(rows) > 5:
        raise ApiError(422, "INVALID_QUERY", "一次只能查询最多 5 期开奖号码")
    verified = gaps = suffix = comparable = red_repeat = blue_repeat = 0
    red_counts, blue_counts = [0] * 33, [0] * 16
    last_red, last_blue = [-1] * 33, [-1] * 16
    draws = []
    for i, row in enumerate(rows):
        if i and _gap(rows[i - 1], row):
            gaps += 1
            suffix = 0
        if row.result_state != "verified":
            suffix = 0
            continue
        try:
            draw = HistoryDraw(code=row.code, reds=row.reds, blue=row.blue)
        except ValueError:
            raise ApiError(409, "NO_VERIFIED_DRAWS", "所查开奖号码不完整，请核实后再试") from None
        if disclose_draws:
            draws.append(draw)
        if suffix:
            comparable += 1
            red_repeat += int(any(n in rows[i - 1].reds for n in draw.reds))
            blue_repeat += int(draw.blue == rows[i - 1].blue)
        for n in draw.reds:
            red_counts[n - 1] += 1
            last_red[n - 1] = i
        blue_counts[draw.blue - 1] += 1
        last_blue[draw.blue - 1] = i
        verified += 1
        suffix += 1

    if not verified or (disclose_draws and verified != len(rows)):
        raise ApiError(409, "NO_VERIFIED_DRAWS", "所查范围缺少已核实的开奖，请调整范围")

    def omissions(last: list[int]) -> list[int | None]:
        # As in trendStats.ts, suffix is a lower bound, never an exact miss
        # count inferred through a pending, disputed or missing draw.
        return [min(suffix, len(rows) - 1 - i) if suffix else None for i in last]

    return HistoryWindow(
        from_issue=rows[0].code, to_issue=rows[-1].code, verified=verified,
        skipped=len(rows) - verified, gaps=gaps, suffix=suffix,
        red_counts=red_counts, blue_counts=blue_counts,
        red_omissions=omissions(last_red), blue_omissions=omissions(last_blue),
        red_repeat=red_repeat, blue_repeat=blue_repeat, comparable=comparable, draws=draws,
    )


def build_history(view: View, data: "SuggestionInput") -> HistoryPlan:
    """Resolve issue codes against this snapshot, never by subtracting codes."""
    query = data.history_query
    if (not query or data.action != "ask" or not data.agent_mode or not data.message
            or data.provider_consent != "deepseek" or data.question_consent is not True
            or data.analysis_consent is not True or data.tool_task or data.reference or data.edit or data.count):
        raise ApiError(422, "INVALID_QUERY", "请确认历史查询范围与本次授权")
    rows = view.select(data.from_issue, data.to_issue, data.generation)
    if not view.current or view.current.code != data.issue:
        raise ApiError(409, "STALE_ISSUE", "可选期次已变化，请核实当前期次", True)
    positions = {row.code: i for i, row in enumerate(view.history[-MAX_HISTORY:])}
    if data.from_issue not in positions:
        raise ApiError(422, "INVALID_QUERY", "历史分析仅支持最近 100 期")
    baseline = None
    boundary_gap = False
    if ref := query.baseline:
        other = view.select(ref.from_issue, ref.to_issue, data.generation)
        if ref.from_issue not in positions:
            raise ApiError(422, "INVALID_QUERY", "两段均须在最近 100 期内")
        if positions[ref.to_issue] + 1 == positions[data.from_issue]:
            boundary_gap = _gap(other[-1], rows[0])
        elif ref.to_issue != data.to_issue or positions[ref.from_issue] >= positions[data.from_issue]:
            raise ApiError(422, "INVALID_QUERY", "请使用紧邻的前段或同一末期的更长基准段")
        baseline = _window(other, False)
    recent = _window(rows, query.metric == "draws")
    if query.metric == "repeat" and (not recent.comparable or (baseline and not baseline.comparable)):
        raise ApiError(422, "INVALID_QUERY", "重号统计需要每段都有连续两期已核实的开奖")
    return HistoryPlan(query, recent, baseline, boundary_gap)


def _name(query: HistoryQuery) -> HistoryName:
    if query.metric == "draws":
        return "get_draws"
    return "compare_periods" if query.baseline else "get_statistics"


def _arguments(query: HistoryQuery) -> dict:
    if query.metric == "draws":
        return {}
    args = {"metric": query.metric, "color": query.color}
    if query.number is not None:
        args["number"] = query.number
    return args


def history_tools(plan: HistoryPlan) -> list[dict]:
    name = _name(plan.query)
    description = {
        "get_draws": "读取确认范围的已核实开奖号码，按期次由早到晚排列。",
        "get_statistics": "读取确认时段内指定指标。号码数组从 01 开始。",
        "compare_periods": "读取确认的主段与基准段统计。按各段已核实期数比较频率，号码数组从 01 开始。",
    }[name]
    properties = {
        key: {"type": "integer" if key == "number" else "string", "enum": [value]}
        for key, value in _arguments(plan.query).items()
    }
    return [{"type": "function", "function": {
        "name": name, "description": description,
        "parameters": {"type": "object", "properties": properties, "required": list(properties),
                       "additionalProperties": False},
    }}]


def _colors(query: HistoryQuery) -> list[str]:
    return ["red", "blue"] if query.color == "both" else [query.color]


def _project(query: HistoryQuery, window: HistoryWindow) -> dict:
    result = window.model_dump(include={"from_issue", "to_issue", "verified", "skipped", "gaps"})
    if query.metric == "draws":
        result["draws"] = [draw.model_dump() for draw in window.draws]
        return result
    for color in _colors(query):
        if query.metric in ("frequency", "overview"):
            counts = getattr(window, color + "_counts")
            result[color + "_counts"] = counts[query.number - 1] if query.number else counts.copy()
        if query.metric in ("omission", "overview"):
            result["suffix"] = window.suffix
            omissions = getattr(window, color + "_omissions")
            result[color + "_omissions"] = omissions[query.number - 1] if query.number else omissions.copy()
        if query.metric in ("repeat", "overview"):
            result["comparable"] = window.comparable
            result[color + "_repeat"] = getattr(window, color + "_repeat")
    return result


def execute_history(plan: HistoryPlan, name: str, args: dict) -> dict:
    """Project just the approved facts. Never resolve model-supplied issue codes."""
    expected = _arguments(plan.query)
    if (type(name) is not str or name != _name(plan.query) or type(args) is not dict
            or args.keys() != expected.keys()
            or any(type(args[k]) is not type(v) or args[k] != v for k, v in expected.items())):
        raise ValueError("历史工具或参数与本次确认不符")
    result = {**expected, "recent": _project(plan.query, plan.recent)}
    if plan.baseline:
        result.update(baseline=_project(plan.query, plan.baseline), boundary_gap=plan.boundary_gap)
    return result


def _numbers(values: list[int], target: int) -> str:
    matches = [f"{i:02d}" for i, value in enumerate(values, 1) if value == target]
    if len(matches) > 6:
        return "、".join(matches[:6]) + f" 等 {len(matches)} 个号码"
    return "、".join(matches)


def _frequency(plan: HistoryPlan, color: str) -> str:
    now, base, n = plan.recent, plan.baseline, plan.query.number
    counts = getattr(now, color + "_counts")
    if not base:
        if n:
            return f"{n:02d} 在 {now.verified} 期中出现 {counts[n - 1]} 次"
        high, low = max(counts), min(counts)
        if high == low:
            return f"所有号码均为 {high} 次"
        return "，".join(
            f"{_numbers(counts, value)} {'并列' if counts.count(value) > 1 else ''}{label}（{value} 次）"
            for value, label in ((high, "最多"), (low, "最少"))
        )

    old = getattr(base, color + "_counts")
    # Rank exact differences with a common denominator. Rounding first can
    # invent a tie between different rates, especially in unequal samples.
    diff = [x * base.verified - y * now.verified for x, y in zip(counts, old)]
    if n:
        delta = diff[n - 1]
        trend = "上升" if delta > 0 else "下降" if delta < 0 else "持平"
        return (f"{n:02d} 的出现占比{trend}（基准 {old[n - 1]}/{base.verified}，"
                f"主段 {counts[n - 1]}/{now.verified}）")
    if not any(diff):
        return "所有号码的出现占比均持平"
    parts = []
    for delta, label in ((max(diff), "升幅"), (min(diff), "降幅")):
        points = abs(delta) * 100 / (base.verified * now.verified)
        rank = "并列最大" if diff.count(delta) > 1 else "最大"
        parts.append(f"{_numbers(diff, delta)} 的{label}{rank}（{points:.2f} 个百分点）")
    return "，".join(parts)


def _omission(window: HistoryWindow, color: str, n: int | None) -> str:
    if not window.suffix:
        return "末期未核实，遗漏未知"
    omissions = getattr(window, color + "_omissions")
    value = omissions[n - 1] if n else max(omissions)
    numbers = f"{n:02d}" if n else _numbers(omissions, value)
    if value == window.suffix:
        return f"{numbers} 至少遗漏 {value} 期"
    rank = "" if n else "并列最长" if omissions.count(value) > 1 else "最长"
    return f"{numbers} 遗漏{rank}（{value} 期）"


def history_reason(plan: HistoryPlan) -> str:
    """Give a deterministic answer even when the optional second turn fails."""
    query = plan.query
    windows = [("主段", plan.recent)]
    if plan.baseline:
        windows.append(("基准段", plan.baseline))
    lines = []
    for label, window in windows:
        summary = f"{label} {window.from_issue}–{window.to_issue} 已核实 {window.verified} 期"
        if window.skipped or window.gaps:
            summary += f"，跳过 {window.skipped} 期，缺口 {window.gaps} 处"
        lines.append(summary + "。")
    if plan.boundary_gap:
        lines.append("两段交界有缺口，未跨段计算重号或遗漏。")
    if query.metric == "draws":
        for draw in plan.recent.draws:
            reds = "、".join(f"{n:02d}" for n in draw.reds)
            lines.append(f"{draw.code} 期红球 {reds}，蓝球 {draw.blue:02d}。")
        return "".join(lines)
    for color in _colors(query):
        ball = "红球" if color == "red" else "蓝球"
        if query.metric in ("frequency", "overview"):
            lines.append(f"{ball} {_frequency(plan, color)}。")
        for label, window in windows:
            prefix = (label if plan.baseline else "") + ball
            if query.metric in ("omission", "overview"):
                lines.append(f"{prefix} {_omission(window, color, query.number)}。")
            if query.metric in ("repeat", "overview"):
                repeats = getattr(window, color + "_repeat")
                ratio = f"{repeats}/{window.comparable} 对相邻期有重号" if window.comparable else "无可比相邻期"
                lines.append(f"{prefix} {ratio}。")
    return "".join(lines)
