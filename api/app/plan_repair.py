"""Server-selected feedback for one explicitly consented plan correction."""

from .intent_plan import PlanCheck, PlanResult, RepairReason, _REVIEW_HEADER, _REVIEW_STOP
from .plan_facts import source_facts
from .plan_sources import clauses, explicit_count, explicit_positions
from .ticket_solver import SolveError, check_static_constraints

# Never put a supplier's error, reasoning or proposed text into a new prompt.
# Identifiers below are reconstructed from the original, consented input.
_HINTS: dict[str, tuple[RepairReason, str]] = {
    "PLAN_SCHEMA": ("schema", "检查每条规则的字段、类型、参数个数和取值范围。无法表达的条件请说明不支持。"),
    "PLAN_SCOPE": ("scope", "分清总注数、指定第几注和历史期数。不要把注序、每注或任意两注当成总数。"),
    "PLAN_TARGET": ("target", "适用注序与原话不一致。对照分句中的主体，逐注核实保留与排除，"
                              "同一号码在不同注可以有相反要求。共用与跨注才用[0]。"),
    "PLAN_EVIDENCE": ("evidence", "依据无法对应原话。sources只填实际分句编号。省略主语、球号或引用前文时，"
                                  "同时引用给出原始条件的分句。"),
    "PLAN_BALL": ("ball", "球号要求不符。核对球色、数字、保留或排除与对应分句，不得借用注序、数量或期数。"),
    "PLAN_MEASURE": ("measure", "数值与指标不一致。逐注核对红球奇偶、大小、和值或跨度和区间上下界，"
                                "区分蓝球的指定顺序与自由选择，不能增加或遗漏限制。"),
    "PLAN_CONFLICT": ("conflict", "存在不能同时满足的硬性条件。"),
}

CORRECTION_PROMPT = (
    "这是唯一一次纠错。feedback由拾彩给出，explicit_targets仅标注部分分句中明确提及的注序，"
    "verified_rules是拾彩从原话直接核实的部分要求，必须保留其含义和适用对象。未列出的要求也要核对。"
    "keep_known和fix_known分别标出已对齐和需修正的known序号，两组都要落实。"
    "recheck按分句指出仍需理解的各项线索，不能当成已核实条件。"
    "根据clauses重建完整方案，保留其他条件、软硬程度和原话依据。不要为了通过检查删除条件。"
    "没把握时返回clarify，不能执行时返回unsupported，不要输出修改说明。"
)

PATCH_PROMPT = _REVIEW_HEADER + (
    "这是唯一一次纠错。仅修正feedback.patch.tasks列出的项，其余本机保留。"
    "任务id与分句号独立。known或check分别指planning.known或planning.checks从1起的序号。"
    "对照原话，每个任务恰好回复一次，逐字复制revision、id和op。add是补漏，replace是改错，"
    "两者都只写该项的正确条件。known项核实后用use引用对应known序号。"
    "check项用rule写这一个条件，sources列出source及相关antecedent和linked。"
    "remove仅撤回本机已查明没有依据的附加限制，只回id和op。"
    "不重写整案、不改总注数或期数。返回结构示意，按实际任务选用："
    '{"status":"patch","revision":"原样复制","edits":[{"id":1,"op":"replace","use":1},'
    '{"id":3,"op":"add","rule":{"kind":"odd","values":[3],"targets":[0],"soft":false,"sources":[2]}}]}。'
) + _REVIEW_STOP

_DIFFERENCES = {
    "reference": "use为数组时只填本题planning.known的顺序编号，从1开始，不能重复。原文分句编号仅用于sources。也可不用引用，完整列出rules。",
    "count": "count应为整批总注数，填写1至5之间的整数。",
    "periods": "periods仅填指定的取样期数，未指定填null。",
    "rules": "必须提供rules数组。逐条写出未被引用覆盖的条件，不能只交付一部分。",
    "use": "use只能引用本题已提供的known编号。也可省略use，在rules完整列出要求。",
    "shape": "ready须给出总注数和非空规则，展开后最多40条。请逐条核对类型与参数数目。",
    "kind": "仅用规则清单里的kind。先判断原意能否表示，不能把多个条件拼成新类型。",
    "values": "values必须是整数数组。每种规则按其定义提供参数，指定蓝球列表表示任选一个。",
    "targets": "targets必须是注序整数数组。不同注的值不同要拆成独立规则。",
    "sources": "sources必须是原话的分句编号整数数组，不要摘录文字。",
    "soft": "soft只能是布尔值，明确可以放宽的偏好才填true。",
    "strength": "核对soft。尽量或优先才是偏好，不能把必须改成尽量，也不能反过来。",
    "assignment": "逐项核对适用注序，避免扩大或缩小范围。",
    "missing": "逐项补回遗漏或改变的条件，尤其核对每个数字的含义。",
    "extra": "去掉原话中没有的额外限制。",
    "source": "相同数字可能出现在不同要求中，逐条引用正确的原话。",
}


def feedback(question: str, check: PlanCheck, *, known: tuple[dict, ...] = ()) -> dict | None:
    issue = _HINTS.get(check.stage)
    if issue is None or check.requests != 1:
        return None
    reason, instruction = issue
    check.repair_reason = reason
    if not check.correctable or reason == "conflict":
        return None
    anchors = {}
    if reason in ("target", "ball", "evidence", "scope"):
        for key, part in clauses(question).items():
            if positions := explicit_positions(part):
                anchors[key] = positions
    # Rebuild all hints from the user's text. Even the ticket count used
    # to resolve relative positions must not come from the failed proposal.
    verified = []
    count = None
    try:
        count = explicit_count(question)
        if count and 1 <= count <= 5:
            facts = check.reading.facts(count) if check.reading else source_facts(question, count)
            if explicit := facts.spec(count):
                check_static_constraints(explicit)
                verified = [r.directive() for r in facts.rules]
    except SolveError:
        check.repair_reason = "conflict"
        return None
    except ValueError:
        # Ambiguous or non-literal positions cannot be used as hints.
        pass
    result = {"reason": reason, "instruction": instruction + _DIFFERENCES.get(check.difference, ""),
              "explicit_targets": anchors, "verified_rules": verified}
    if delta := check.comparison:
        if known and tuple(verified) == known:
            result["keep_known"] = list(delta.matched)
            result["fix_known"] = list(delta.retry)
        if count and delta.recheck:
            result["recheck"] = [item.hint() for item in delta.recheck[:40]]
        if delta.extra and check.difference != "extra":
            result["instruction"] += _DIFFERENCES["extra"]
    if check.missing:
        result["missing"] = list(check.missing[:40])
        result["instruction"] += ("missing列出未核实的原话分句号。重新读每一项，按实际语义补全对应规则和来源。"
                                  "不能仅扩大引文或删除已有要求。无法完整表达就停止。")
    return result


def clarification() -> PlanResult:
    return PlanResult(status="clarify", spec=None, periods=None, evidence=[])
