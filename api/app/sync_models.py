"""Personal data validated identically at the HTTP and storage boundaries."""

from typing import Annotated, Literal, Self

from pydantic import AfterValidator, Field, field_validator, model_validator

from .models import Blue, Code, Model, Red


RecordId = Annotated[str, Field(pattern=r"^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$")]


def ordered(numbers: list[int]) -> list[int]:
    if numbers != sorted(set(numbers)):
        raise ValueError("号码应为严格升序且不重复")
    return numbers


Reds = Annotated[list[Red], AfterValidator(ordered)]


class Selection(Model):
    reds: Reds = Field(max_length=6)
    blue: Blue | None


class Exclusions(Model):
    reds: Reds = Field(max_length=27)
    blues: Annotated[list[Blue], AfterValidator(ordered)] = Field(max_length=15)


def check_selection(pick: Selection, locked: Selection, excluded: Exclusions) -> None:
    if not set(locked.reds).issubset(pick.reds) or (locked.blue is not None and locked.blue != pick.blue):
        raise ValueError("锁定号码必须已选中")
    if set(excluded.reds).intersection(pick.reds) or pick.blue in excluded.blues:
        raise ValueError("不能排除已选中的号码")


class SyncDraft(Model):
    origin: Literal["manual", "mixed", "random"]
    pick: Selection
    locked: Selection
    excluded: Exclusions

    @model_validator(mode="after")
    def check_rules(self) -> Self:
        pick, locked, excluded = self.pick, self.locked, self.excluded
        if not (pick.reds or pick.blue or excluded.reds or excluded.blues):
            raise ValueError("空草稿应使用删除操作")
        check_selection(pick, locked, excluded)
        return self


class SyncFavorite(Model):
    name: str = Field(min_length=1, max_length=24)
    reds: Reds = Field(min_length=6, max_length=6)
    blue: Blue

    @field_validator("name", mode="before")
    @classmethod
    def trim_name(cls, value):
        if isinstance(value, str):
            # The browser enforces maxlength in UTF-16 code units. A label
            # that exceeds this limit would make its entire sync page unreadable.
            value = value.strip()
            if ("\0" in value or not value.replace("\ufeff", "").strip() or
                    len(value.encode("utf-16-le")) > 48):
                raise ValueError("收藏名称无效或过长")
        return value


class SyncPoint(Model):
    code: Code
    color: Literal["red", "blue"]
    n: Red

    @model_validator(mode="after")
    def check_ball(self) -> Self:
        if self.color == "blue" and self.n > 16:
            raise ValueError("蓝球范围为 1 至 16")
        return self

    def endpoint(self) -> tuple[str, str, int]:
        return self.code, self.color, self.n


class SyncCircle(Model):
    id: RecordId
    kind: Literal["circle"]
    a: SyncPoint


class SyncLine(Model):
    id: RecordId
    kind: Literal["line"]
    a: SyncPoint
    b: SyncPoint


class SyncAnalysis(Model):
    startCode: Code
    endCode: Code
    connected: bool
    marks: list[Annotated[SyncCircle | SyncLine, Field(discriminator="kind")]] = Field(min_length=1, max_length=1000)

    @model_validator(mode="after")
    def check_marks(self) -> Self:
        # Endpoint order does not distinguish two copies of the same line.
        ids, shapes = set(), set()
        for mark in self.marks:
            points = {mark.a.endpoint()}
            if isinstance(mark, SyncLine):
                if mark.a == mark.b:
                    raise ValueError("连线起点和终点不能相同")
                points.add(mark.b.endpoint())
            shape = frozenset(points)
            if mark.id in ids or shape in shapes:
                raise ValueError("标记重复")
            ids.add(mark.id)
            shapes.add(shape)
        return self
