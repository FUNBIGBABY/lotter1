"""Structured suggestions, opt-in questions and bounded reply references."""

import asyncio
import re
import unicodedata
from dataclasses import dataclass
from enum import Enum
from math import comb
from typing import TYPE_CHECKING, Annotated, Literal, Self
from uuid import UUID

from pydantic import AfterValidator, Field, ValidationError, field_validator, model_validator

from .agent_modes import AgentMode
from .history_tools import HistoryPlan, HistoryQuery, HistoryResult
from .assistant_analysis import DrawAnalysis, summarize
from .ticket_facts import ticket_facts, validate_batch_request, validate_ticket_request
from .assistant_runtime import Declined
from .assistant_text import (UnsafeText, asks_for_ticket, clarify_repeat_unit, screen_answer, validate_analysis,
                             validate_counts, validate_edit_description, validate_question)
from .models import MAX_HISTORY, Blue, Code, Model, ResponseBase, Revision
from .service import ApiError, View
from .solve_models import SolveSpec
from .sync_models import Exclusions, Reds, Selection, check_selection

if TYPE_CHECKING:
    from .agent_tools import ToolPlan
    from .solve_engine import SolvePlan

Action = Literal["complete", "suggest", "analyze", "ask"]
ExpectedOutput = Literal["ticket", "analysis"]
ToolTask = Literal["avoid_previous", "explain_ticket", "generate_ticket"]
ToolName = Literal["get_previous_draw", "generate_ticket", "get_ticket_facts"]
Count = Annotated[int, Field(ge=0, le=MAX_HISTORY)]
BatchSize = Annotated[int, Field(ge=2, le=5)]


class SuggestionDraft(Model):
    pick: Selection
    locked: Selection
    excluded: Exclusions

    @model_validator(mode="after")
    def check_rules(self) -> Self:
        check_selection(self.pick, self.locked, self.excluded)
        return self


class Candidate(Model):
    reds: Reds = Field(min_length=6, max_length=6)
    blue: Blue


class SolveResult(Model):
    spec: SolveSpec
    met: list[bool] = Field(min_length=1, max_length=40)
    previous_issue: Code | None
    previous: Candidate | None
    requests: int = Field(ge=0, le=2)
    fallback: bool

    @model_validator(mode="after")
    def check_rules(self) -> Self:
        if (len(self.met) != len(self.spec.rules)
                or any(not passed and not rule.soft for passed, rule in zip(self.met, self.spec.rules))
                or bool(self.previous_issue) != bool(self.previous)
                or self.spec.needs_previous() != bool(self.previous)
                or (self.requests == 0 and self.fallback)):
            raise ValueError("方案与条件核算结果不符")
        return self


def distinct(candidates: list[Candidate]) -> list[Candidate]:
    if len({(*item.reds, item.blue) for item in candidates}) != len(candidates):
        raise ValueError("同一组建议中不能有重复的整注号码")
    return candidates


Batch = Annotated[list[Candidate], Field(min_length=2, max_length=5), AfterValidator(distinct)]


PlanId = Annotated[UUID, Field(strict=False)]


class PlanIdentity(Model):
    """An immutable version of a set. Ticket IDs follow the displayed order."""

    set_id: PlanId
    ticket_ids: list[PlanId] = Field(min_length=1, max_length=5)
    revision: Revision
    parent_revision: Revision | None

    @model_validator(mode="after")
    def check_identity(self) -> Self:
        if len(set(self.ticket_ids)) != len(self.ticket_ids) or self.set_id in self.ticket_ids:
            raise ValueError("方案和各注的编号必须独立")
        if (self.parent_revision is None) != (self.revision == 1) or (
                self.parent_revision is not None and self.parent_revision >= self.revision):
            raise ValueError("方案的父版本必须早于本版")
        return self


class PreviousReply(Model):
    answer: str = Field(min_length=1, max_length=96, repr=False)
    candidate: Candidate | None


class ReplyReference(PreviousReply):
    issue: Code
    generation: Revision
    from_issue: Code
    to_issue: Code
    token: str = Field(pattern=r"^[0-9a-f]{64}$", repr=False)
    plan: PlanIdentity | None = Field(default=None, exclude_if=lambda value: value is None)

    @model_validator(mode="after")
    def check_ticket(self) -> Self:
        if self.plan and (not self.candidate or len(self.plan.ticket_ids) != 1):
            raise ValueError("引用的方案必须只有一注")
        return self


class BallEdit(Model):
    color: Literal["red", "blue"]
    remove: int = Field(ge=1, le=33)
    replace_with: int | None = Field(default=None, ge=1, le=33)

    def constraints(self, original: Candidate, draft: SuggestionDraft) -> SuggestionDraft:
        """Make changing any other ball impossible, even if the model ignores the question."""
        reds = set(draft.locked.reds)
        blue = draft.locked.blue
        excluded, blues = set(draft.excluded.reds), set(draft.excluded.blues)
        target = self.replace_with
        if self.color == "red":
            if self.remove not in original.reds or target in original.reds or blue not in (None, original.blue):
                raise ValueError("请核对要更换的红球与锁定条件")
            reds.update(n for n in original.reds if n != self.remove)
            if target is not None:
                reds.add(target)
            blue = original.blue
            excluded.add(self.remove)
        else:
            if self.remove != original.blue or (target is not None and blue not in (None, target)):
                raise ValueError("请核对要更换的蓝球与锁定条件")
            reds.update(original.reds)
            blue = target if target is not None else blue
            blues.add(self.remove)
        keep = Selection(reds=sorted(reds), blue=blue)
        avoid = Exclusions(reds=sorted(excluded), blues=sorted(blues))
        return SuggestionDraft(pick=keep, locked=keep, excluded=avoid)


class SuggestionInput(Model):
    issue: Code
    generation: Revision
    from_issue: Code
    to_issue: Code
    draft_version: int = Field(ge=0, le=2**53 - 1)
    action: Action
    draft: SuggestionDraft | None
    message: str = Field(default="", max_length=2000, repr=False, description="仅真实开奖个人版指定模式时可超过 256 字符")
    agent_mode: AgentMode | None = Field(default=None, exclude_if=lambda mode: mode is None,
                                         description="仅真实开奖个人版金额预算启用时，确认本次请求的模式")
    expected_output: ExpectedOutput | None = Field(default=None, exclude_if=lambda value: value is None,
                                                  description="仅个人版独立提问。ticket 要求交付单注，analysis 仅交付文字")
    tool_task: ToolTask | None = Field(default=None, exclude_if=lambda task: task is None,
                                       description="仅确认本轮工具、外发范围和最多请求次数后填写。不可用于多注或改球")
    history_query: HistoryQuery | None = Field(default=None, exclude_if=lambda value: value is None,
                                              description="本次授权的历史指标和可选对照范围。主段使用 from_issue 和 to_issue")
    solve_spec: SolveSpec | None = Field(default=None, exclude_if=lambda value: value is None,
                                        description="已确认的逐注及整组条件。省略模型模式及发送授权时仅在本机计算")
    provider_consent: Literal["deepseek"] | None = Field(default=None, description="仅确认本次 DeepSeek 请求后填写")
    question_consent: bool | None = Field(default=None, description="仅 ask 确认发送本次问题原文时为 true")
    analysis_consent: Literal[True] | None = Field(default=None, description="仅 ask 确认本次统计汇总或指定历史查询的外发范围时为 true")
    context_id: str | None = Field(default=None, repr=False, description="游客或临时对话在本页生成的随机编号",
                                   pattern=r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
    reference: ReplyReference | None = Field(default=None, repr=False)
    reference_consent: bool | None = Field(default=None, description="仅确认引用预览中的答复及号码时为 true")
    edit: BallEdit | None = None
    variant: int = Field(default=0, ge=0, le=99)
    count: BatchSize | None = Field(default=None, exclude_if=lambda n: n is None,
                                    description="真实个人版一次生成 2–5 注。单注省略，不与引用或换球合用")

    @field_validator("message")
    @classmethod
    def valid_message(cls, text: str) -> str:
        if "\0" in text:
            raise ValueError("指令包含无效字符")
        text.encode("utf-8")
        return text.strip()

    @field_validator("analysis_consent", mode="before")
    @classmethod
    def explicit_analysis_consent(cls, value):
        # Literal[True] alone can compare equal to the JSON number 1.
        if value is not None and value is not True:
            raise ValueError("请明确确认本次统计范围")
        return value

    @model_validator(mode="after")
    def check_question(self) -> Self:
        if self.expected_output is not None and (
                not self.agent_mode or self.action != "ask" or self.reference or self.edit
                or self.count or self.tool_task or self.history_query or self.solve_spec):
            raise ValueError("仅个人版独立提问可指定回复类型")
        if self.solve_spec:
            if (self.action != "ask" or not self.draft or self.history_query or self.tool_task or self.reference
                    or self.edit or self.solve_spec.count != (self.count or 1)
                    or (self.agent_mode and not self.analysis_consent)
                    or (not self.agent_mode and (self.message or self.provider_consent or self.question_consent
                                                or self.analysis_consent or self.context_id))):
                raise ValueError("请单独确认本次选号条件和计算方式")
        if self.history_query is not None:
            if (not self.agent_mode or self.action != "ask" or not self.analysis_consent
                    or self.tool_task or self.reference or self.edit or self.count or not self.draft
                    or self.draft.locked.reds or self.draft.locked.blue
                    or self.draft.excluded.reds or self.draft.excluded.blues):
                raise ValueError("历史分析只读取确认范围，不支持同时选号、引用或修改号码")
        if self.tool_task is not None:
            if (not self.agent_mode or self.action != "ask" or not self.analysis_consent
                    or self.count is not None or self.edit is not None):
                raise ValueError("请重新确认单注工具及本次统计授权")
            if self.tool_task == "explain_ticket":
                if not self.reference or not self.reference.candidate:
                    raise ValueError("解释须引用一注已核实的号码")
            elif self.reference:
                raise ValueError("本次生成不读取历史答复")
        if self.agent_mode is not None and self.provider_consent != "deepseek":
            raise ValueError("请确认本次助手模式及发送范围")
        if self.agent_mode is None and len(self.message) > 256:
            raise ValueError("试用指令不能超过 256 字符")
        if self.count is not None and (self.action == "analyze" or self.draft is None or self.reference):
            raise ValueError("多注需要单独发起选号请求")
        if self.context_id and self.provider_consent != "deepseek":
            raise ValueError("仅真实试用可传本页对话编号")
        if self.reference is not None:
            if self.action != "ask" or not self.reference_consent or not self.question_consent:
                raise ValueError("引用上文需要单独确认")
            if self.edit:
                if self.reference.candidate is None or not self.draft:
                    raise ValueError("缺少待修改的候选号码")
                self.edit.constraints(self.reference.candidate, self.draft)
        elif self.reference_consent is not None or self.edit:
            raise ValueError("请先选择要引用的答复")
        if self.action != "ask":
            if self.question_consent or self.analysis_consent:
                raise ValueError("快捷指令不接受问题授权")
            return self
        if self.draft is None or self.draft.pick != self.draft.locked:
            raise ValueError("提问仅需提供锁定和排除号码")
        # Archived cards share this schema but never carry a question or consent.
        # Only live requests with both confirmations may enter prepare().
        if self.message or self.provider_consent or self.question_consent or self.analysis_consent:
            if not self.question_consent or self.provider_consent != "deepseek":
                raise ValueError("请确认问题发送范围")
            validate_question(self.message, agent=self.agent_mode is not None)
        return self


class DrawFrequencies(Model):
    sample_size: Count
    red_counts: list[Count] = Field(min_length=33, max_length=33)
    blue_counts: list[Count] = Field(min_length=16, max_length=16)


class ModelReply(Model):
    statistics: DrawFrequencies
    candidate: Candidate | None
    candidates: Batch | None = None


class QuestionReply(ModelReply):
    answer: str = Field(min_length=1, max_length=2000, repr=False)


class ToolResult(Model):
    """Task-local receipt. No provider messages, arguments or reasoning."""

    task: ToolTask
    ticket_ref: Literal["A"]
    previous_issue: Code | None = None
    requests: int = Field(ge=1, le=2)
    fallback: bool
    tools: list[ToolName] = Field(min_length=1, max_length=2)

    @model_validator(mode="after")
    def check_scope(self) -> Self:
        if (self.task == "avoid_previous") != bool(self.previous_issue):
            raise ValueError("上期期号与本次授权不符")
        if self.task == "explain_ticket":
            allowed = [["get_ticket_facts"]]
        elif self.task == "generate_ticket":
            allowed = [["generate_ticket"]]
        else:
            allowed = [["generate_ticket"], ["get_previous_draw", "generate_ticket"]]
        if self.tools not in allowed:
            raise ValueError("工具记录与本次授权不符")
        return self


class SuggestionResult(ResponseBase):
    issue: Code
    from_issue: Code
    to_issue: Code
    draft_version: int
    action: Action
    simulated: bool
    statistics: DrawFrequencies
    candidate: Candidate | None
    candidates: Batch | None = Field(default=None, exclude_if=lambda rows: rows is None,
                                     description="仅多注时返回，按建议顺序排列。此时 candidate 和 reference 为空")
    explanation: str
    plan: PlanIdentity | None = Field(default=None, exclude_if=lambda value: value is None)
    tool_result: ToolResult | None = Field(default=None, exclude_if=lambda value: value is None)
    history_result: HistoryResult | None = Field(default=None, exclude_if=lambda value: value is None)
    solve_result: SolveResult | None = Field(default=None, exclude_if=lambda value: value is None)
    reference: ReplyReference | None = Field(default=None, repr=False)

    @model_validator(mode="after")
    def check_card(self) -> Self:
        if self.solve_result:
            if (self.source != "snapshot" or self.action != "ask" or self.simulated or self.tool_result
                    or self.history_result or (self.candidates and self.candidate)
                    or self.solve_result.spec.count != (1 if self.candidate else len(self.candidates or []))):
                raise ValueError("条件选号与交付的号码卡不符")
        if self.history_result:
            recent = self.history_result.recent
            if (self.action != "ask" or self.simulated or self.source != "snapshot" or self.candidate
                    or self.candidates or self.plan or self.tool_result or self.reference
                    or (recent.from_issue, recent.to_issue) != (self.from_issue, self.to_issue)
                    or recent.verified != self.statistics.sample_size
                    or recent.red_counts != self.statistics.red_counts or recent.blue_counts != self.statistics.blue_counts):
                raise ValueError("历史分析的范围、统计或卡片类型不符")
        if self.plan:
            count = 1 if self.candidate else len(self.candidates or [])
            if self.source != "snapshot" or len(self.plan.ticket_ids) != count or (self.candidate and self.candidates):
                raise ValueError("方案编号和返回号码不符")
        if self.reference and self.reference.plan != self.plan:
            raise ValueError("签名引用和方案版本不符")
        if self.tool_result:
            readonly = self.tool_result.task == "explain_ticket"
            if (self.action != "ask" or self.simulated or self.source != "snapshot" or self.candidates
                    or readonly != (self.candidate is None)):
                raise ValueError("工具任务不允许交付此类号码卡")
        return self


@dataclass(frozen=True, slots=True, repr=False)
class SuggestionContext:
    """Only ask may carry a confirmed question and one explicitly selected excerpt."""

    action: Action
    variant: int
    required_reds: tuple[int, ...]
    required_blue: int | None
    excluded_reds: tuple[int, ...]
    excluded_blues: tuple[int, ...]
    sample_size: int
    red_counts: tuple[int, ...]
    blue_counts: tuple[int, ...]
    question: str = ""
    previous: PreviousReply | None = None
    editing: bool = False
    analysis: DrawAnalysis | None = None
    count: int | None = None
    agent_mode: AgentMode | None = None
    task_id: str | None = None
    tool_plan: "ToolPlan | None" = None
    history_plan: HistoryPlan | None = None
    solve_plan: "SolvePlan | None" = None
    expected_output: ExpectedOutput | None = None

    def frequencies(self) -> DrawFrequencies:
        return DrawFrequencies(sample_size=self.sample_size,
                               red_counts=list(self.red_counts), blue_counts=list(self.blue_counts))

    def combinations(self) -> int:
        locked = len(self.required_reds)
        reds = comb(33 - locked - len(self.excluded_reds), 6 - locked)
        return reds * (1 if self.required_blue else 16 - len(self.excluded_blues))


def check_current(view: View, data: SuggestionInput) -> None:
    if view.generation != data.generation:
        raise ApiError(409, "STALE_GENERATION", "开奖数据已更新，请重新读取期次", True)
    if view.current is None or view.current.code != data.issue:
        raise ApiError(409, "STALE_ISSUE", "可选期次已变化，请核实当前期次", True)


def prepare(view: View, data: SuggestionInput) -> SuggestionContext:
    check_current(view, data)
    rows = view.select(data.from_issue, data.to_issue, data.generation)
    red_counts, blue_counts = [0] * 33, [0] * 16
    sample_size = 0
    for row in rows:
        if row.result_state != "verified":
            continue
        sample_size += 1
        for red in row.reds:
            red_counts[red - 1] += 1
        blue_counts[row.blue - 1] += 1

    if not sample_size and data.action in ("analyze", "ask"):
        raise ApiError(409, "NO_VERIFIED_DRAWS", "所选范围暂无已核实的开奖，请调整范围")
    if data.action == "ask" and not (data.solve_spec and not data.agent_mode) and not (
            data.question_consent and data.provider_consent and data.message):
        raise ApiError(422, "INVALID_QUERY", "请确认本次问题和发送范围")
    draft = data.draft if data.action != "analyze" else None
    previous = None
    if data.reference:
        # Construct the provider object explicitly. Never serialize a signed
        # ReplyReference subclass at the adapter boundary.
        previous = PreviousReply(answer=data.reference.answer, candidate=data.reference.candidate)
        if data.edit:
            draft = data.edit.constraints(previous.candidate, draft)
    required = None
    if draft:
        required = draft.pick if data.action == "complete" else draft.locked
    context = SuggestionContext(
        action=data.action, variant=data.variant, agent_mode=data.agent_mode,
        required_reds=tuple(required.reds) if required else (),
        required_blue=required.blue if required else None,
        excluded_reds=tuple(draft.excluded.reds) if draft else (),
        excluded_blues=tuple(draft.excluded.blues) if draft else (),
        sample_size=sample_size, red_counts=tuple(red_counts), blue_counts=tuple(blue_counts),
        question=data.message if data.action == "ask" else "",
        previous=previous, editing=data.edit is not None,
        analysis=summarize(rows) if (data.action == "ask" and data.analysis_consent
                                     and not data.history_query and not data.solve_spec) else None,
        count=data.count, expected_output=data.expected_output,
    )
    # Preferences have already been merged. Never reserve quota or loosen a
    # binding rule just to satisfy a requested batch size.
    if data.count and data.count > context.combinations():
        raise ApiError(409, "INSUFFICIENT_COMBINATIONS", "可选组合不足，请减少注数或放宽选号条件和偏好")
    return context


class RejectedReply(Enum):
    """Only fixed categories may cross the adapter on a failed paid response."""

    TICKET = "INVALID_TICKET"
    EXPLANATION = "INVALID_EXPLANATION"

    def __bool__(self) -> bool:
        # Like an empty provider body, settle the attempt as failed.
        return False

    def error(self) -> ApiError:
        message = ("号码、注数或选号条件未通过核验" if self is self.TICKET else "助手说明未通过核验")
        return ApiError(502, self.value, message + "，未自动重试", True)


RECHECK_NOTICE = "原说明未通过核验，已按实际号码重新核算。"
Picks = Candidate | list[Candidate] | None


def check_output(expected: ExpectedOutput | None, candidate: Candidate | None, candidates: list[Candidate] | None):
    """A confirmed output type can only narrow what an ordinary ask may deliver."""
    if expected is not None and (candidates is not None or (expected == "ticket") != (candidate is not None)):
        raise RejectedReply.TICKET.error()


def checked_candidate(context: SuggestionContext, raw: object) -> Picks:
    return checked_reply(context, raw)[0]


def checked_reply(context: SuggestionContext, raw: object) -> tuple[Picks, str | None]:
    # Only ask permits a bounded text field. Reject model-supplied operations.
    invalid = ApiError(502, "INVALID_SUGGESTION", "未能核实助手结果，请核对额度或继续手选", True)
    agent = context.agent_mode is not None
    if agent and isinstance(raw, RejectedReply):
        raise raw.error()
    bad_ticket = RejectedReply.TICKET.error() if agent else invalid
    bad_text = RejectedReply.EXPLANATION.error() if agent else invalid
    # Pydantic instances can be constructed without validation. Accept
    # only the decoded JSON objects here, including the nested objects.
    if type(raw) is not dict or type(raw.get("statistics")) is not dict:
        raise invalid
    if raw.get("candidate") is not None and type(raw["candidate"]) is not dict:
        raise bad_ticket
    if context.count is None:
        if "candidates" in raw:
            raise bad_ticket
    elif (raw.get("candidate") is not None or type(raw.get("candidates")) is not list
          or len(raw["candidates"]) != context.count or any(type(pick) is not dict for pick in raw["candidates"])):
        raise bad_ticket
    try:
        result = (QuestionReply if context.action == "ask" else ModelReply).model_validate(raw)
    except ValidationError as exc:
        fields = {e["loc"][0] for e in exc.errors(include_input=False) if e["loc"]}
        if fields.intersection(("candidate", "candidates")):
            raise bad_ticket from None
        raise invalid from None
    stats = context.frequencies()
    if result.statistics != stats:
        raise invalid
    check_output(context.expected_output, result.candidate, result.candidates)
    picks = _check_picks(context, result, bad_ticket)
    if not isinstance(result, QuestionReply):
        return picks, None
    try:
        plain = screen_answer(result.answer, context.question, agent=agent)
        if context.editing:
            validate_edit_description(result.answer, context.previous.candidate, result.candidate)
    except UnsafeText:
        raise invalid from None
    except ValueError:
        raise bad_text from None
    answer = result.answer
    try:
        validate_counts(plain, stats, context.question)
        if context.analysis:
            if agent and not picks:
                answer = clarify_repeat_unit(answer, context.analysis)
                if answer != result.answer:
                    screen_answer(answer, context.question, agent=True)
            validate_analysis(answer, stats, context.analysis, result.candidate,
                              context.previous.candidate if context.previous else None)
    except ValueError:
        # A bad number in optional commentary never relaxes a ticket rule.
        # Discard the text before signing, logging or saving any part of it.
        requested = (context.expected_output == "ticket" if context.expected_output is not None else
                     context.count or context.editing or asks_for_ticket(context.question))
        if agent and picks and requested and (context.count or context.analysis):
            return picks, RECHECK_NOTICE
        raise bad_text from None
    return picks, answer


def _check_picks(context: SuggestionContext, result: ModelReply, invalid: ApiError) -> Picks:

    def allowed(pick: Candidate) -> bool:
        return (set(context.required_reds).issubset(pick.reds)
                and context.required_blue in (None, pick.blue)
                and not set(context.excluded_reds).intersection(pick.reds)
                and pick.blue not in context.excluded_blues)

    if result.candidates is not None:
        if context.action == "analyze" or context.previous or context.editing or not all(map(allowed, result.candidates)):
            raise invalid
        if context.agent_mode and context.action == "ask":
            try:
                validate_batch_request(context.question, result.candidates, context.frequencies())
            except ValueError:
                raise invalid from None
        return result.candidates
    candidate = result.candidate
    if context.action == "ask" and candidate is None and not context.editing:
        return None
    if context.action == "analyze":
        if candidate is not None:
            raise invalid
        return None
    if candidate is None or not allowed(candidate):
        raise invalid
    if context.editing and (not context.previous or not context.previous.candidate or context.action != "ask"):
        raise invalid
    if context.action == "ask" and (context.analysis or context.expected_output == "ticket"):
        try:
            validate_ticket_request(context.question, candidate, context.frequencies())
        except ValueError:
            raise invalid from None
    return candidate


_ASK_WHY = re.compile(r"为什么|为啥|为何|怎么选|理由|搭配思路|选号思路|选择依据")
_ASK_LEADER = re.compile(
    r"(?:红球|红号|六红|6红).{0,20}(?:出现|开出|频次|次数)(?:次数)?(?:最多|最高)|(?:次数最多|频次最高).{0,12}(?:红球|红号)"
)
_ASK_CERTAINTY = re.compile(r"(?:保证|确保|一定|必定|肯定|百分之百|100%).{0,8}中(?:大|头)?奖|必中")


def pick_observations(ctx: SuggestionContext, pick: Candidate, *, original: bool = False) -> str:
    """Explain only checkable features, with ranks local to these six reds."""
    if not ctx.agent_mode or ctx.editing:
        return ""
    line = "".join(unicodedata.normalize("NFKC", ctx.question).split())
    notes = []
    if _ASK_CERTAINTY.search(line):
        notes.append("不能保证中奖，历史统计仅供参考。")
    why = _ASK_WHY.search(line) and not re.search(r"(不用|无需|不要|别|不必|不需要)(解释|说明|说|给出理由)", line)
    if why and not original:
        rules = []
        if ctx.required_reds:
            rules.append("保留红球 " + "、".join(f"{n:02}" for n in ctx.required_reds))
        if ctx.required_blue:
            rules.append(f"固定蓝球 {ctx.required_blue:02}")
        if ctx.excluded_reds or ctx.excluded_blues:
            rules.append("避开排除号码")
        if rules:
            notes.append("本注按条件" + "，".join(rules) + "。")
    if original and why and "蓝" in line:
        hits = ctx.blue_counts[pick.blue - 1]
        rank = 1 + sum(n > hits for n in ctx.blue_counts)
        notes.append(f"按样本开出次数，本注蓝球在全部蓝球中排第 {rank}。")
    if (why and ("蓝" not in line or "红" in line)) or _ASK_LEADER.search(line):
        peak = max(ctx.red_counts[n - 1] for n in pick.reds)
        leaders = [f"{n:02}" for n in pick.reds if ctx.red_counts[n - 1] == peak]
        if peak:
            label = "并列最多，各" if len(leaders) > 1 else "最多，"
            notes.append(f"本注六个红球中，{'、'.join(leaders)} 在样本内出现次数{label}为 {peak} 次。")
        else:
            notes.append("本注六个红球在样本内均未开出。")
    if why:
        notes.append("这些数据只能说明组合特点，无法还原选中原因或预测下期。")
    return "".join(notes)


def explain_picks(context: SuggestionContext, picks: Candidate | list[Candidate]) -> str:
    """Compose the displayed and signed explanation from the final verified cards."""
    if isinstance(picks, list):
        red_count = len({n for pick in picks for n in pick.reds})
        blue_count = len({pick.blue for pick in picks})
        totals = [sum(pick.reds) for pick in picks]
        return (f"这 {len(picks)} 注共用到 {red_count} 个不同红球、{blue_count} 个不同蓝球。"
                f"各注红球和值从 {min(totals)} 到 {max(totals)}。")
    facts = ticket_facts(picks)
    blue_hits = context.blue_counts[picks.blue - 1]
    blue_rank = 1 + sum(n > blue_hits for n in context.blue_counts)
    prefix = ""
    if context.editing and context.previous and context.previous.candidate:
        old = context.previous.candidate
        if old.blue != picks.blue:
            prefix = f"蓝球 {old.blue:02} 换成 {picks.blue:02}，红球不变。"
        else:
            removed, = set(old.reds) - set(picks.reds)
            added, = set(picks.reds) - set(old.reds)
            prefix = f"红球 {removed:02} 换成 {added:02}，其余号码不变。"
    return (prefix + f"本注红球和值 {facts.total}，跨度 {facts.span}，奇偶 {facts.odd}:{6 - facts.odd}。"
            f"所选 {context.sample_size} 期内，蓝球 {picks.blue:02} 开出 {blue_hits} 次，"
            f"按次数从多到少排第 {blue_rank}。" + pick_observations(context, picks))


def explain(context: SuggestionContext, *, simulated: bool = True) -> str:
    if context.action == "analyze":
        red = context.red_counts.index(max(context.red_counts))
        blue = context.blue_counts.index(max(context.blue_counts))
        detail = (f"所选范围内有 {context.sample_size} 期已核实开奖。"
                  f"红球 {red + 1:02} 开出 {context.red_counts[red]} 次，"
                  f"蓝球 {blue + 1:02} 开出 {context.blue_counts[blue]} 次。")
    else:
        kept = "已选号码" if context.action == "complete" else "锁定号码"
        source = "模拟" if simulated else "DeepSeek "
        detail = f"{source}组合保留{kept}，避开排除号码。"
    return detail + "开奖具有随机性，历史次数不代表未来概率。"


def _red_combination(pool: list[int], needed: int, rank: int) -> list[int]:
    """Skip whole blocks of combinations sharing a prefix, visiting at most 33 balls."""
    chosen = []
    for i, n in enumerate(pool):
        if not needed:
            break
        block = comb(len(pool) - i - 1, needed - 1)
        if rank >= block:
            rank -= block
        else:
            chosen.append(n)
            needed -= 1
    return chosen


class MockAdapter:
    """A deterministic fixture, never an external service or prediction."""

    scenarios = ("ok", "invalid", "miscount", "unavailable", "timeout", "key-invalid", "balance-low")

    def __init__(self, scenario: str = "ok"):
        if scenario not in self.scenarios:
            raise ValueError("无效的模拟场景")
        self.scenario = scenario

    async def generate(self, context: SuggestionContext) -> dict:
        if self.scenario == "timeout":
            await asyncio.Event().wait()
        if self.scenario == "unavailable":
            raise Declined("Simulated provider failure")
        if self.scenario == "key-invalid":
            raise Declined(report_reason="PROVIDER_AUTH")
        if self.scenario == "balance-low":
            raise Declined(report_reason="PROVIDER_BALANCE")

        counts = context.frequencies().model_dump()
        picks = []
        if context.action != "analyze":
            # Keep the original fixture order for variant 0.
            red_pool = [n for n in dict.fromkeys((*range(3, 34, 5), *range(1, 34)))
                        if n not in context.required_reds and n not in context.excluded_reds]
            blues = [context.required_blue] if context.required_blue else [
                n for n in dict.fromkeys((8, *range(1, 17))) if n not in context.excluded_blues
            ]
            needed = 6 - len(context.required_reds)
            total = comb(len(red_pool), needed)
            # Spread successive samples across the legal combinations. A
            # power of 37 is coprime to every C(n,k) here because n <= 33.
            # Change both colours where possible, then use the next blue
            # on each pass through the reds before repeating a full ticket.
            for offset in range(context.count or 1):
                cycle, index = divmod(context.variant + offset, total)
                extra = _red_combination(red_pool, needed, (index * 37**4) % total)
                picks.append({"reds": sorted((*context.required_reds, *extra)),
                              "blue": blues[(index + cycle) % len(blues)]})
        if self.scenario == "invalid":
            picks[-1:] = [{"reds": [1, 1, 3, 4, 5, 6], "blue": 17}]
        if self.scenario == "miscount":
            counts["red_counts"][0] += 1
        if context.count:
            return {"statistics": counts, "candidate": None, "candidates": picks}
        return {"statistics": counts, "candidate": picks[0] if picks else None}
