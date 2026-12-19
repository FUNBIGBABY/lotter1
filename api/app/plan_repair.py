"""Server-selected feedback for one explicitly consented plan correction."""

from .intent_plan import PlanCheck, PlanResult, RepairReason
from .plan_sources import clauses, explicit_positions

# Never put a supplier's error, reasoning or proposed text into a new prompt.
# Identifiers below are reconstructed from the original, consented input.
_HINTS: dict[str, tuple[RepairReason, str]] = {
    "PLAN_SCHEMA": ("schema", "检查每条规则的字段、类型、参数个数和取值范围。无法表达的条件请说明不支持。"),
    "PLAN_SCOPE": ("scope", "分清总注数、指定第几注和历史期数。不要把注序、每注或任意两注当成总数。"),
    "PLAN_TARGET": ("target", "适用注序与原话不一致。对照分句中的主体，逐注核实保留与排除，"
                              "同一号码在不同注可以有相反要求。共用与跨注才用[0]。"),
    "PLAN_EVIDENCE": ("evidence", "依据无法对应原话。sources只填实际分句编号。省略主语、球号或引用前文时，"
                                  "同时引用给出原始条件的分句。"),
    "PLAN_BALL": ("ball", "指定球号缺少原话依据。核对球色、数字和对应分句，不得借用注序、数量或期数。"),
    "PLAN_MEASURE": ("measure", "数值与指标不一致。逐注核对红球奇偶、大小、和值或跨度和区间上下界，"
                                "区分蓝球的指定顺序与自由选择，不能增加或遗漏限制。"),
    "PLAN_CONFLICT": ("conflict", "存在不能同时满足的硬性条件。"),
}

CORRECTION_PROMPT = (
    "这是唯一一次纠错。feedback由拾彩给出，explicit_targets仅标注部分分句中明确提及的注序，"
    "请根据clauses重新列出完整方案，保留其他条件、软硬程度和原话依据。不要为了通过检查删除条件。"
    "没把握时返回clarify，不能执行时返回unsupported，不要输出修改说明。"
)


def feedback(question: str, check: PlanCheck) -> dict | None:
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
    return {"reason": reason, "instruction": instruction, "explicit_targets": anchors}


def clarification() -> PlanResult:
    return PlanResult(status="clarify", spec=None, periods=None, evidence=[])
