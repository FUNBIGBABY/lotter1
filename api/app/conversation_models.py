"""Issue-scoped conversation turns. Only an explicit ask can carry a question."""

from typing import Annotated, Literal, Self
from uuid import UUID

from pydantic import UUID4, AwareDatetime, Field, model_validator

from .assistant_models import BallEdit, PlanIdentity, SuggestionDraft, SuggestionInput, SuggestionResult
from .models import Code, Model, Revision
from .preference_models import MemoryUse, Version

GrantId = Annotated[UUID4, Field(strict=False)]


class ConversationInput(Model):
    mode: Literal["ordinary", "temporary"]
    conversation_id: UUID | None = Field(strict=False, description="新建普通会话或临时对话时传 null")
    base_version: int = Field(ge=0, le=2**53 - 2, description="新建普通会话或临时对话时传 0")
    suggestion: SuggestionInput = Field(
        description="仅 ask 双重确认后填写 message。仅 analyze 的 draft 为 null，suggest 和 ask 的 pick 与 locked 必须相同"
    )
    memory_version: Version | None = Field(default=None, description="选号按此版本读取偏好，留空不读取")
    temporary_grant: GrantId | None = Field(default=None, description="仅临时选号读取偏好时提供，须匹配本次授权版本")
    confirm_locked: bool = Field(default=False, description="明确确认本次优先使用锁定号码")

    @model_validator(mode="after")
    def check_scope(self) -> Self:
        if self.mode == "ordinary" and self.suggestion.context_id is not None:
            raise ValueError("普通会话不接受本页对话编号")
        if (self.conversation_id is None) != (self.base_version == 0):
            raise ValueError("会话编号与版本不符")
        if self.mode == "temporary" and self.conversation_id is not None:
            raise ValueError("临时对话不能引用普通会话")
        if (self.temporary_grant is not None) != (self.mode == "temporary" and self.memory_version is not None):
            raise ValueError("临时对话使用偏好时需要配对的授权和版本，普通对话不能携带临时授权")
        if self.memory_version is not None and self.suggestion.action in ("analyze", "ask"):
            raise ValueError("分析走势和自由提问不能读取长期偏好")
        if self.confirm_locked and self.memory_version is None:
            raise ValueError("确认锁定冲突时必须指明偏好版本")
        if self.suggestion.action != "ask" and self.suggestion.message:
            raise ValueError("仅支持结构化指令，请勿上传原文")
        draft = self.suggestion.draft
        if (self.suggestion.action == "analyze") != (draft is None):
            raise ValueError("仅分析走势时省略草稿")
        if self.suggestion.action == "suggest" and draft.pick != draft.locked:
            raise ValueError("另选一组仅需提供锁定和排除号码")
        return self


class ConversationSummary(Model):
    id: UUID
    title: str
    version: Revision
    updated_at: AwareDatetime


class ConversationTurn(Model):
    version: Revision
    label: str
    suggestion: SuggestionInput
    result: SuggestionResult
    memory: MemoryUse | None = None


class BatchRevision(Model):
    """Only a single delta or an immutable restore pointer, never replacement tickets."""

    conversation_id: UUID = Field(strict=False)
    base_version: int = Field(ge=1, le=2**53 - 2)
    issue: Code
    generation: Revision
    source_version: Revision
    source_plan: PlanIdentity
    current: SuggestionDraft
    position: int | None = Field(default=None, ge=1, le=5)
    edit: BallEdit | None = None
    restore_version: Revision | None = None

    @model_validator(mode="after")
    def check_change(self) -> Self:
        size = len(self.source_plan.ticket_ids)
        if (size < 2 or not self.source_plan.revision <= self.source_version <= self.base_version
                or self.current.pick != self.current.locked
                or (self.edit is None) != (self.position is None) or (self.edit is None) == (self.restore_version is None)):
            raise ValueError("请只选择一个改号或恢复操作")
        if self.restore_version is not None:
            if self.restore_version > self.base_version or self.restore_version == self.source_version:
                raise ValueError("恢复版本无效")
        elif (self.position > size or self.edit.replace_with in (None, self.edit.remove)
              or (self.edit.color == "blue" and max(self.edit.remove, self.edit.replace_with) > 16)):
            raise ValueError("请核对目标注和替换号码")
        return self


class BatchRevisionReply(Model):
    request_id: UUID
    conversation: ConversationSummary
    turn: ConversationTurn


class ConversationList(Model):
    request_id: UUID
    items: list[ConversationSummary]
    next_offset: int | None


class ConversationDetail(Model):
    request_id: UUID
    conversation: ConversationSummary
    turns: list[ConversationTurn]
    next_before: Revision | None


class ConversationReply(Model):
    request_id: UUID
    conversation: ConversationSummary | None
    result: SuggestionResult
    memory: MemoryUse | None = None


class ConversationDeleted(Model):
    request_id: UUID
    id: UUID


class StopReceipt(Model):
    request_id: UUID
    accepted: Literal[True]
