"""Local operator reports. No request bodies, identifiers, model output or external sinks."""

import os
from collections import Counter
from datetime import date, timedelta
from pathlib import Path
from string import Template
from tempfile import mkstemp
from threading import Lock

from .assistant_quota import DUPLICATES, QuotaService
from .assistant_runtime import AssistantRuntime
from .service import ApiError

# Only these aggregate keys and fixed descriptions can reach a report.
REASONS = {
    "PLAN_ENVELOPE": ("条件回复格式异常", "核对完成状态、JSON 和输出上限"),
    "PLAN_SCHEMA": ("条件结构异常", "核对字段、类型和范围"),
    "PLAN_SCOPE": ("条件与要求冲突", "核对任务、注数和期数"),
    "PLAN_EVIDENCE": ("条件原话不符", "核对原文摘录是否连续完整"),
    "PLAN_TARGET": ("条件注序不符", "核对被引用的注序、共用条件和整组关系"),
    "PLAN_MEASURE": ("数值或统计指标不符", "核对有序蓝球列表、和值、跨度与逐注区间"),
    "PLAN_CONFLICT": ("指定条件冲突", "核对各注硬性要求及跨注关系"),
    "PLAN_BALL": ("球号缺少依据", "核对对应原话是否包含指定号码"),
    "ASSISTANT_TIMEOUT": ("响应超时", "核实预占和服务状态，避免重复发送"),
    "ASSISTANT_UNAVAILABLE": ("服务不可用", "检查服务状态和未决预占"),
    "PROVIDER_AUTH": ("模型凭据失效", "暂停助手并核实凭据配置"),
    "PROVIDER_BALANCE": ("服务余额不足", "暂停助手并核实服务余额"),
    "INPUT_LIMIT": ("输入超限", "检查结构化输入的字节上限"),
    "PREVIOUS_UNAVAILABLE": ("上期尚未核实", "检查紧邻期号及核实状态"),
    "TOOL_CONFLICT": ("工具条件冲突", "检查上期排除与锁定条件"),
    "SOLVE_CONFLICT": ("选号条件冲突", "核对共用、单注和跨注条件"),
    "SOLVE_LIMIT": ("本机搜索达到上限", "原条件未改变，可重新搜索"),
    "TOOL_UNAVAILABLE": ("工具请求未通过", "核对本次授权、参数及模型返回格式"),
    "INVALID_SUGGESTION": ("结果校验失败", "复核格式、球号、统计和输出上限"),
    "INVALID_TICKET": ("号码核验失败", "复核球号、注数及已确认条件"),
    "INVALID_EXPLANATION": ("说明核验失败", "复核文字安全、说明和核实数据的一致性"),
    "INSUFFICIENT_COMBINATIONS": ("可选组合不足", "减少注数或放宽选号条件和偏好"),
    "BUDGET_EXHAUSTED": ("预算不足", "核对试用上限、已结算和预占"),
    "QUOTA_EXHAUSTED": ("个人次数用尽", "核实当前次数与待核实请求"),
    "QUOTA_UNAVAILABLE": ("计次服务异常", "检查计次库和迁移版本"),
    "ASSISTANT_DISABLED": ("助手已停用", "确认试用开关，基础功能可继续使用"),
    "ASSISTANT_BUSY": ("并发已满", "稍后再试，不自动排队"),
    "REQUEST_STOPPED": ("已停止等待", "已发送的请求请核对用量回执"),
    "DUPLICATE": ("重复请求", "刷新额度，避免重复点击"),
    "ACCESS": ("身份或授权变化", "检查登录、访客凭证与授权状态"),
    "CONTEXT": ("期次或会话变化", "刷新期次与会话后再试"),
    "INVALID_QUERY": ("请求无效", "检查请求格式和参数"),
    "OTHER": ("其他异常", "检查本机服务和数据源"),
}

_DUPLICATE_CODES = {code for code, _ in DUPLICATES.values()}

# No arbitrary provider names, values or identifiers. A 200 clarification
# may follow two invalid attempts, so keep these counters separate from HTTP.
_PLAN_LABELS = {
    "eligible", "ineligible", "skip.envelope", "skip.consent", "skip.user", "skip.invalid",
    "skip.limit", "skip.stopped", "skip.budget", "second.invalid",
    "repair.patch", "repair.rebuild",
    "result.ready", "result.clarify", "result.unsupported", "result.format", "result.verification",
    "result.limit", "result.budget",
}
for _step in ("first", "second"):
    _PLAN_LABELS.update(f"{_step}.{code}" for code in REASONS if code.startswith("PLAN_"))
    _PLAN_LABELS.update(f"{_step}.{status}" for status in ("ready", "clarify", "unsupported"))
    _PLAN_LABELS.update(f"{_step}.field.{name}" for name in (
        "status", "count", "periods", "rules", "need", "use", "targets", "kind", "values", "soft", "sources",
        "shape", "extra_field"))


def _category(reason: str | None) -> str:
    if reason in _DUPLICATE_CODES:
        return "DUPLICATE"
    if reason in ("GUEST_REQUIRED", "SESSION_CHANGED", "ACCOUNT_PAUSED", "MEMORY_DISABLED", "TRIAL_ONLY"):
        return "ACCESS"
    if reason in ("STALE_GENERATION", "STALE_ISSUE", "VERSION_CONFLICT", "CONVERSATION_NOT_FOUND",
                  "NO_VERIFIED_DRAWS", "REFERENCE_UNAVAILABLE"):
        return "CONTEXT"
    return reason if reason in REASONS else "OTHER"


class TrialReport:
    """Per-process HTTP counters, plus on-demand totals from the shared ledger."""

    def __init__(self, meter: QuotaService, runtime: AssistantRuntime, *, conversations: bool):
        self._meter, self._runtime = meter, runtime
        self._scope = "account" if conversations else "guest"
        self._days: dict[date, Counter] = {}
        self._lock = Lock()

    def record(self, status: int, elapsed_ms: int, reason: str | None, plan: tuple | list = ()):
        # Never query the ledger in the response path. The counters are not used for admission.
        try:
            day = self._meter.today()
        except ApiError:
            # A broken clock must not change an already settled HTTP response.
            return
        with self._lock:
            totals = self._days.setdefault(day, Counter())
            totals["requests"] += 1
            totals["elapsed_ms"] += elapsed_ms
            totals.update(label for label in plan if label in _PLAN_LABELS)
            if 200 <= status < 300:
                totals["success"] += 1
            else:
                totals[_category(reason)] += 1
            if len(self._days) > 7:
                del self._days[min(self._days)]

    def _budget(self, day: date) -> dict | None:
        try:
            ledger = self._meter.totals(day)
        except ApiError:
            # HTTP failures are still useful when the ledger itself is unavailable.
            return None
        used = ledger.charged_units + ledger.held_units
        limit = self._meter.policy.budget_units
        return {
            "success": ledger.success, "failed": ledger.failed, "reserved": ledger.reserved,
            "uncertain": ledger.uncertain, "charged_units": ledger.charged_units,
            "held_units": ledger.held_units, "remaining_units": None if limit is None else max(0, limit - used),
            "used_percent": round(used * 100 / limit, 1) if limit else None,
            "can_reserve": limit is None or used + self._meter.policy.reserve_units <= limit,
        }

    def snapshot(self, day: date | None = None) -> dict:
        today = self._meter.today()
        day = day or today
        if not today - timedelta(days=6) <= day <= today:
            raise ValueError("仅支持最近 7 个北京时间自然日")
        budget = self._budget(day)
        policy = self._meter.policy
        with self._lock:
            counts = self._days.get(day, Counter()).copy()
        n = counts["requests"]
        planning = {k: v for k, v in counts.items() if k in _PLAN_LABELS}
        provider = self._runtime.deepseek_budget
        if provider is not None:
            from .deepseek_budget import BudgetError
            try:
                lifetime = provider.snapshot()
            except BudgetError:
                lifetime = None
        return {
            "day": day.isoformat(), "timezone": "Asia/Shanghai", "simulated": provider is None,
            **({"deepseek_lifetime": lifetime} if provider is not None else {}),
            "scope": self._scope, "enabled_now": self._runtime.enabled,
            **({"plan_process": planning} if planning else {}),
            "http_process": {
                "requests": n, "success": counts["success"], "failed": n - counts["success"],
                "average_ms": round(counts["elapsed_ms"] / n, 1) if n else None,
                "reasons": {k: v for k, v in counts.most_common() if k in REASONS},
            },
            "ledger": budget,
            "ledger_error": None if budget is not None else "QUOTA_UNAVAILABLE",
            "current_policy": {
                "daily_limit": policy.guest_limit, "budget_units": policy.budget_units,
                "reserve_units": policy.reserve_units, "charge_units": policy.charge_units,
            },
        }


def _provider_summary(data: dict) -> str:
    if data["simulated"]:
        return ""
    budget = data["deepseek_lifetime"]
    if budget is None:
        return "无法核实 DeepSeek 累计用量，已暂停发送。请检查本机独立账本。"
    state = "可用" if budget["can_reserve"] else "已暂停"
    if "spending" in budget:
        usage = budget["spending"]
        return (
            f"当前个人预算{state}。今日已请求 {usage['day_attempts']} 次，估算 ¥{usage['day_estimated'] / 1e6:.6f}，"
            f"今日剩余 ¥{usage['day_remaining'] / 1e6:.6f}。本月估算 ¥{usage['month_estimated'] / 1e6:.6f}，"
            f"本月剩余 ¥{usage['month_remaining'] / 1e6:.6f}。待核实 {usage['pending']} 次，"
            f"预留 ¥{usage['month_held'] / 1e6:.6f}。旧试用回执 {usage['legacy_attempts']} 次另列。"
            "按高峰未缓存价估算，实际费用以平台账单为准。"
        )
    return (
        f"全程已占用 {budget['attempts']} / {budget['max_attempts']} 次，待核实 {budget['pending']} 次。"
        f"全局试用额度{state}，跨日不重置。输入 {budget['prompt_tokens']} token，"
        f"其中缓存命中 {budget['cached_tokens']}，输出 {budget['completion_tokens']} token。"
        f"按高峰未缓存价估算 ¥{budget['estimated_micro_cny'] / 1_000_000:.6f}，"
        f"未决预占 ¥{budget['held_micro_cny'] / 1_000_000:.6f}。实际费用以平台账单为准。"
    )


def _display(data: dict) -> dict:
    http, ledger, policy = data["http_process"], data["ledger"], data["current_policy"]
    cap = policy["budget_units"]
    personal = cap is None
    values = {
        **policy, "day": data["day"], "reasons": http["reasons"],
        "budget_units": "不设上限" if personal else cap,
        "daily_allowance": "不设每日次数上限" if personal else f"每人每日 {policy['daily_limit']} 次",
        "mode": "本机模拟" if data["simulated"] else "DeepSeek Flash",
        "note": "不涉及真实费用" if data["simulated"] else "每次确认发送可能产生 API 费用",
        "units": "模拟单位" if data["simulated"] else "日额度单位",
        "provider_summary": _provider_summary(data),
        "audience": "本机个人版" if personal else ("账号会话" if data["scope"] == "account" else "游客"),
        "switch": "已开启" if data["enabled_now"] else "已停用",
        "latency": f"{http['average_ms']} ms" if http["requests"] else "暂无",
        "attempts": http["requests"], "ok": http["success"], "errors": http["failed"],
    }
    if ledger is None:
        return {
            **values, "percent": "未知", "paid_width": 0, "held_width": 0,
            "availability": "无法核实账本，请检查计次库及 0007_reports 迁移",
            "charged_units": "—", "held_units": "—", "remaining_units": "—", "reserved": "—",
            "uncertain": "—", "delivered": "—", "settled_failures": "—",
        }
    paid = min(100, ledger["charged_units"] * 100 / cap) if cap else 0
    held = min(100 - paid, ledger["held_units"] * 100 / cap) if cap else 0
    return {
        **values, **ledger,
        "remaining_units": "—" if personal else ledger["remaining_units"],
        "percent": "—" if personal else (f"{ledger['used_percent']}%" if cap else "零预算"),
        "paid_width": round(paid, 3), "held_width": round(held, 3),
        "availability": "每日不限次" if personal else ("可预占" if ledger["can_reserve"] else "不足以预占"),
        "delivered": ledger["success"], "settled_failures": ledger["failed"],
    }


def as_text(data: dict) -> str:
    values = _display(data)
    reasons = "　".join(f"{REASONS[key][0]} {count}" for key, count in values["reasons"].items())
    return (
        "{day} 北京时间 · {audience} · {mode} · 助手当前{switch}\n"
        "本进程请求 {attempts}　成功 {ok}　未成功 {errors}　平均耗时 {latency}\n"
        "账本成功 {delivered}　已知失败 {settled_failures}　处理中 {reserved}　待核实 {uncertain}\n"
        "{units} · 当前日预算 {budget_units}　已结算 {charged_units}　预占 {held_units}　"
        "剩余 {remaining_units}　占用 {percent}（单次 {reserve_units}，{availability}）\n"
    ).format(**values) + (reasons or "本进程当日暂无未成功请求") + (
        "\n" + values["provider_summary"] if values["provider_summary"] else "")


def export_html(data: dict) -> Path:
    values = _display(data)
    rows = "".join(f"<li><b>{REASONS[key][0]}</b><strong>{count} 次</strong><span>{REASONS[key][1]}</span></li>"
                   for key, count in values["reasons"].items())
    template = Path(__file__).with_name("assistant_report.html").read_text(encoding="utf8")
    summary = values["provider_summary"]
    provider = f"<section><h2>DeepSeek · 试用累计</h2><p>{summary}</p></section>" if summary else ""
    html = Template(template).substitute(values, provider=provider, rows=rows or "<li>本进程当日暂无未成功请求</li>")
    private = Path(__file__).resolve().parents[1] / "var" / "reports"
    private.mkdir(parents=True, exist_ok=True, mode=0o700)
    if private.resolve() != private:
        raise OSError("请使用本机独立的报告目录")
    fd, name = mkstemp(prefix=f"assistant-{data['day']}-", suffix=".html", dir=private)
    with os.fdopen(fd, "w", encoding="utf8") as file:
        file.write(html)
    return Path(name)
