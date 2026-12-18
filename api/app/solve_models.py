"""Normalized, explicitly reviewed conditions for a bounded local ticket search."""

from typing import Annotated, Literal, Self

from pydantic import Field, model_validator

from .models import Model

RuleKind = Literal["odd", "small", "zones", "sum", "span", "run", "blue_odd",
                   "keep_red", "avoid_red", "keep_blue", "avoid_blue",
                   "overlap", "distinct_blue", "avoid_previous", "frequency"]
_LIMITS = {
    "odd": (1, 0, 6), "small": (1, 0, 6), "zones": (3, 0, 6),
    "sum": (2, 0, 999), "span": (2, 0, 999), "run": (1, 1, 6),
    "blue_odd": (1, 0, 1), "overlap": (1, 0, 6),
    "distinct_blue": (0, 0, 0), "avoid_previous": (0, 0, 0),
}


class SolveRule(Model):
    target: int = Field(ge=0, le=5, description="0 为共用条件或整组关系，其余为从 1 开始的注序")
    kind: RuleKind
    values: list[Annotated[int, Field(ge=0, le=999)]] = Field(max_length=33)
    soft: bool

    @model_validator(mode="after")
    def check_rule(self) -> Self:
        nums = self.values
        if self.target and self.kind in ("overlap", "distinct_blue", "avoid_previous"):
            raise ValueError("整组条件不能指定单注")
        if self.kind in _LIMITS:
            size, lo, hi = _LIMITS[self.kind]
            if len(nums) != size or any(not lo <= n <= hi for n in nums):
                raise ValueError("条件个数或数值无效")
            if self.kind == "zones" and sum(nums) != 6:
                raise ValueError("三区合计应为六个红球")
            if self.kind in ("sum", "span") and nums[0] > nums[1]:
                raise ValueError("条件的下界不能大于上界")
        elif self.kind == "frequency":
            if len(nums) != 2 or not 1 <= nums[0] <= 6 or not 1 <= nums[1] <= 100:
                raise ValueError("请核对满足频次条件的红球数和最低次数")
        else:
            limit = 33 if self.kind.endswith("_red") else 16
            if not nums or len(set(nums)) != len(nums) or not 1 <= min(nums) <= max(nums) <= limit:
                raise ValueError("请核对号码范围和重复项")
        return self


class SolveSpec(Model):
    count: int = Field(ge=1, le=5)
    rules: list[SolveRule] = Field(min_length=1, max_length=40)

    @model_validator(mode="after")
    def check_group(self) -> Self:
        if any(rule.target > self.count or (self.count == 1 and rule.kind in ("overlap", "distinct_blue"))
               for rule in self.rules):
            raise ValueError("请核对注数和条件作用范围")
        return self

    def needs_previous(self) -> bool:
        return any(rule.kind == "avoid_previous" for rule in self.rules)
