"""Account memory accepts only confirmed ball rules, never prompts or profile data."""

from typing import Annotated, Literal, Self
from uuid import UUID

from pydantic import AfterValidator, Field, model_validator

from .assistant_models import SuggestionDraft, SuggestionInput
from .models import Model, Red
from .service import ApiError
from .sync_models import Exclusions, Selection

Version = Annotated[int, Field(ge=0, le=2**53 - 1)]
LIMITS = {"red": (6, 27), "blue": (1, 15)}


class Preference(Model):
    color: Literal["red", "blue"]
    num: Red
    choice: Literal["like", "keep", "exclude"]

    @model_validator(mode="after")
    def check_color(self) -> Self:
        if self.color == "blue" and self.num > 16:
            raise ValueError("蓝球范围为 1 至 16")
        return self


def ordered(items: list[Preference]) -> list[Preference]:
    if len({(p.color, p.num) for p in items}) != len(items):
        raise ValueError("同色同号只可设置一种偏好")
    for color, (slots, exclusions) in LIMITS.items():
        if (sum(p.choice == "keep" and p.color == color for p in items) > slots
                or sum(p.choice == "exclude" and p.color == color for p in items) > exclusions):
            raise ValueError("保留或排除的号码过多")
    return sorted(items, key=lambda p: (p.color == "blue", p.num))


Rules = Annotated[list[Preference], Field(max_length=49), AfterValidator(ordered)]


class PreferenceUpdate(Model):
    base_version: int = Field(ge=0, le=2**53 - 2)
    enabled: bool | None = Field(default=None, description="单独切换记忆，关闭时保留已保存的偏好")
    items: Rules | None = Field(default=None, description="仅开启后可单独替换整组偏好，空数组表示清空")

    @model_validator(mode="after")
    def separate_consent(self) -> Self:
        if len(self.model_fields_set) != 2 or (self.enabled is None) == (self.items is None):
            raise ValueError("请分别确认记忆开关与偏好变更")
        return self


class PreferenceState(Model):
    request_id: UUID
    enabled: bool
    version: Version
    items: Rules


class MemoryUse(Model):
    version: Version
    applied: Rules
    skipped: Rules

    @model_validator(mode="after")
    def check_partition(self) -> Self:
        ordered(self.applied + self.skipped)
        return self


def apply_preferences(data: SuggestionInput, version: int, items: list[Preference],
                      confirm_locked: bool) -> tuple[SuggestionInput, MemoryUse]:
    """Compose a single adapter request without changing the saved draft or memory."""
    draft = data.draft
    if draft is None or data.action == "analyze":
        raise ValueError("只有选号可使用偏好")
    picked = {"red": set(draft.pick.reds), "blue": {draft.pick.blue} if draft.pick.blue else set()}
    locked = {"red": set(draft.locked.reds), "blue": {draft.locked.blue} if draft.locked.blue else set()}
    excluded = {"red": set(draft.excluded.reds), "blue": set(draft.excluded.blues)}
    applied, skipped = [], []
    for color, (slots, exclusions) in LIMITS.items():
        rules = [p for p in items if p.color == color]
        keep = {p.num for p in rules if p.choice == "keep"} - excluded[color]
        avoid = {p.num for p in rules if p.choice == "exclude"}
        if not confirm_locked and (locked[color] & avoid or len(locked[color] | keep) > slots):
            raise ApiError(409, "MEMORY_LOCK_CONFLICT", "锁定号码和偏好冲突，请确认本次优先使用锁定号码")
        # Hard rules have priority over soft likes. Explicit picks and exclusions
        # are already in the sets and can never be displaced by either class.
        for rule in sorted(rules, key=lambda p: (p.choice == "like", p.num)):
            if rule.choice == "exclude":
                target, conflict, limit = excluded[color], picked[color], exclusions
            else:
                target, conflict, limit = picked[color], excluded[color], slots
            if rule.num in conflict or (rule.num not in target and len(target) == limit):
                skipped.append(rule)
            else:
                target.add(rule.num)
                applied.append(rule)

    selection = Selection(reds=sorted(picked["red"]), blue=next(iter(picked["blue"]), None))
    # "suggest" keeps only locked balls. The adapter's binding set includes
    # effective rules for this request only. History retains the original locks.
    effective = SuggestionDraft(pick=selection, locked=selection if data.action == "suggest" else draft.locked,
                                excluded=Exclusions(reds=sorted(excluded["red"]), blues=sorted(excluded["blue"])))
    return data.model_copy(update={"draft": effective}), MemoryUse(version=version, applied=applied, skipped=skipped)
