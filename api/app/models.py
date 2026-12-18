from datetime import date, datetime, timedelta, timezone
from typing import Annotated, Literal, Self
from uuid import UUID

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, model_validator

BEIJING = timezone(timedelta(hours=8))
MAX_HISTORY = 100
Code = Annotated[str, Field(pattern=r"^[0-9]+$")]
Revision = Annotated[int, Field(ge=1, le=2**53 - 1)]
Red = Annotated[int, Field(ge=1, le=33)]
Blue = Annotated[int, Field(ge=1, le=16)]
Schedule = Literal["pending", "verified", "suspended"]
Result = Literal["pending", "verified", "review"]
Source = Literal["sample", "snapshot"]
PickOrigin = Literal["manual", "mixed", "random", "ai"]


class Model(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class RevisionEntry(Model):
    version: Revision
    reds: list[Red] = Field(min_length=6, max_length=6)
    blue: Blue
    source_ref: str = Field(min_length=1)
    checked_at: AwareDatetime
    source_digest: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")
    reason: str | None = None

    @model_validator(mode="after")
    def check_order(self) -> Self:
        if self.reds != sorted(set(self.reds)):
            raise ValueError("红球应为严格升序且不重复")
        return self


class IssueFields(Model):
    code: Code
    draw_date: date
    previous_code: Code | None
    selection_from: AwareDatetime | None
    cutoff_at: AwareDatetime | None
    schedule_state: Schedule
    result_state: Result


class Record(IssueFields):
    sort_key: int
    schedule_source: str | None = None
    schedule_checked_at: AwareDatetime | None = None
    sealed_at: AwareDatetime | None = None
    revisions: list[RevisionEntry] = Field(default_factory=list)
    active_version: Revision | None = None
    result_observed_at: AwareDatetime | None = None
    review_reason: Literal["invalid", "conflict"] | None = None

    @model_validator(mode="after")
    def check_record(self) -> Self:
        if self.review_reason and self.result_state != "review":
            raise ValueError("核验原因与状态不符")
        if self.schedule_state == "verified" and not all((
            self.selection_from, self.cutoff_at, self.schedule_source, self.schedule_checked_at,
        )):
            raise ValueError("已核实安排缺少时间或依据")
        if self.selection_from and self.cutoff_at and self.selection_from >= self.cutoff_at:
            raise ValueError("确认窗口无效")
        if self.schedule_state == "verified" and self.sealed_at and self.sealed_at < self.cutoff_at:
            raise ValueError("不能提前封存")
        if self.result_state == "verified" and not self.revisions:
            raise ValueError("已核实结果缺少版本")
        if self.revisions:
            if not self.sealed_at or self.result_state == "pending":
                raise ValueError("期次尚未封存或状态不符")
            if self.active_version != len(self.revisions):
                raise ValueError("当前版本必须指向最后一次修订")
            previous = self.sealed_at
            for i, revision in enumerate(self.revisions, 1):
                if (revision.version != i or revision.checked_at < previous or
                        revision.checked_at.astimezone(BEIJING).date() < self.draw_date):
                    raise ValueError("结果版本或核验时间无效")
                previous = revision.checked_at
        elif self.active_version is not None:
            raise ValueError("不能指向缺失的版本")
        return self


class Snapshot(Model):
    schema_version: Literal[1]
    generation: Revision
    published_at: AwareDatetime
    issues: list[Record] = Field(min_length=1)

    @model_validator(mode="after")
    def check_snapshot(self) -> Self:
        seen = set()
        previous = None
        last_cutoff = None
        open_schedule = False
        for issue in self.issues:
            if issue.code in seen:
                raise ValueError("期号重复")
            seen.add(issue.code)
            if previous and (issue.sort_key <= previous.sort_key or issue.draw_date <= previous.draw_date):
                raise ValueError("排序与开奖日期必须严格递增")
            if issue.previous_code is not None and (not previous or issue.previous_code != previous.code):
                raise ValueError("前驱必须是紧邻的已知期次，缺口须留空")
            for stamp in (issue.sealed_at, issue.schedule_checked_at, issue.result_observed_at,
                          issue.revisions[-1].checked_at if issue.revisions else None):
                if stamp and stamp > self.published_at:
                    raise ValueError("快照包含发布时尚未核验的记录")
            if issue.schedule_state == "verified":
                if last_cutoff and issue.selection_from < last_cutoff:
                    raise ValueError("确认窗口重叠或顺序错误")
                last_cutoff = issue.cutoff_at
                if not issue.sealed_at and issue.cutoff_at > self.published_at:
                    open_schedule = True
            if issue.sealed_at and open_schedule:
                raise ValueError("已封存期不能排在未来期次之后")
            previous = issue
        return self


class Issue(IssueFields):
    gap_before: bool
    version: Revision | None
    result_checked_at: AwareDatetime | None = None
    reds: list[Red] = Field(max_length=6)
    blue: Blue | None


class ResponseBase(Model):
    request_id: UUID
    source: Source
    generation: Revision


class State(ResponseBase):
    server_now: AwareDatetime
    replay_enabled: bool = Field(default_factory=bool)
    current_issue: Issue | None
    pending_issues: list[Issue]
    latest_draw: Issue | None
    history_from: Code | None
    history_to: Code | None
    history_count: int


class Draws(ResponseBase):
    current_code: Code | None
    draws: list[Issue]


class ReplayTarget(Model):
    # Allow only coordinates. Never serialize a partially redacted Issue.
    code: Code
    draw_date: date
    previous_code: Code | None
    gap_before: bool


class ReplayHistory(ResponseBase):
    server_now: AwareDatetime
    target: ReplayTarget
    draws: list[Issue] = Field(max_length=MAX_HISTORY)


class ReplayReveal(ResponseBase):
    server_now: AwareDatetime
    draw: Issue
    next_target: ReplayTarget | None = None


class Problem(Model):
    code: Literal["STALE_GENERATION", "INVALID_QUERY", "INVALID_RANGE", "UNKNOWN_ISSUE", "REPLAY_DISABLED",
                  "RANGE_TOO_LARGE", "SNAPSHOT_UNAVAILABLE", "NOT_FOUND", "METHOD_NOT_ALLOWED", "INTERNAL_ERROR",
                  "ASSISTANT_DISABLED", "ASSISTANT_BUSY", "ASSISTANT_TIMEOUT", "ASSISTANT_UNAVAILABLE",
                  "INVALID_SUGGESTION", "INVALID_TICKET", "INVALID_EXPLANATION", "STALE_ISSUE",
                  "NO_VERIFIED_DRAWS", "REFERENCE_UNAVAILABLE", "INPUT_LIMIT",
                  "PREVIOUS_UNAVAILABLE", "TOOL_CONFLICT", "TOOL_UNAVAILABLE",
                  "INSUFFICIENT_COMBINATIONS", "SOLVE_CONFLICT", "SOLVE_LIMIT", "BATCH_CONFLICT",
                  "CONVERSATION_UNAVAILABLE", "CONVERSATION_NOT_FOUND", "VERSION_CONFLICT",
                  "MEMORY_DISABLED", "MEMORY_VERSION_CONFLICT", "MEMORY_LOCK_CONFLICT", "MEMORY_GRANT_INVALID",
                  "PREFERENCE_UNAVAILABLE",
                  "GUEST_REQUIRED", "QUOTA_EXHAUSTED", "BUDGET_EXHAUSTED", "QUOTA_UNAVAILABLE",
                  "REQUEST_PENDING", "REQUEST_COMPLETED", "REQUEST_FAILED", "REQUEST_UNCERTAIN", "REQUEST_STOPPED"]
    message: str
    retryable: bool


class Failure(Model):
    request_id: UUID
    error: Problem
