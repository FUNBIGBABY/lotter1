"""Server-authored, issue-scoped conversation turns. No free text or identity in requests."""

from typing import Literal, Self
from uuid import UUID

from pydantic import AwareDatetime, Field, model_validator

from .assistant_models import SuggestionInput, SuggestionResult
from .models import Model, Revision


class ConversationInput(Model):
    mode: Literal["ordinary", "temporary"]
    conversation_id: UUID | None = Field(strict=False, description="新建普通会话或临时对话时传 null")
    base_version: int = Field(ge=0, le=2**53 - 2, description="新建普通会话或临时对话时传 0")
    suggestion: SuggestionInput = Field(
        description="message 留空。仅 analyze 的 draft 为 null，suggest 的 pick 与 locked 必须相同"
    )

    @model_validator(mode="after")
    def check_scope(self) -> Self:
        if (self.conversation_id is None) != (self.base_version == 0):
            raise ValueError("会话编号与版本不符")
        if self.mode == "temporary" and self.conversation_id is not None:
            raise ValueError("临时对话不能引用普通会话")
        if self.suggestion.message:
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


class ConversationDeleted(Model):
    request_id: UUID
    id: UUID
