"""Partial numerical evidence, separate from the executable literal grammar."""

import re

from .plan_sources import _BOUNDS, _MEASURES, _NUM, _number

_AMOUNT = re.compile(rf"({_NUM})[个颗枚](?!区)")
_HITS = re.compile(rf"({_NUM})[次回]")
_LENGTH = re.compile(rf"({_NUM})[个颗枚]?连")
_HALF = re.compile(r"平分|均分|对半|一半|半数|各半|半壁")
_UPPER = re.compile(r"最多|至多|不超过|不多于|不得超过|不能超过|不要超过|上限|以内|以下")
_LOWER = re.compile(r"至少|最少|不低于|不少于|下限|以上|及以上")
_NONE = re.compile(r"不能|不准|不得|不许|不要|(?<!分)别|没|禁止|避免|不重|不撞|无")
_UNCLEAR = re.compile(r"不必|不用|不是|无需|不能不|不一定|不要求|或者|除外")


def _single(pattern: re.Pattern, text: str) -> int | None:
    matches = pattern.findall(text)
    if len(matches) == 1 and len(matches[0]) <= 3:
        try:
            return _number(matches[0])
        except ValueError:
            pass
    return None


def _interval(text: str, kind: str) -> tuple[int, ...]:
    if sum(bool(p.search(text)) for p in _MEASURES.values()) != 1:
        return ()
    lo, hi = (21, 183) if kind == "sum" else (5, 32)
    ranges = _BOUNDS.findall(text)
    if len(ranges) == 1:
        low, high = map(int, ranges[0])
        return max(low, lo), min(high, hi)
    # Only a single bound can use the other natural endpoint. Do not
    # assign ball quantities to a measure, or round strict inequalities.
    values = re.findall(r"(?<!\d)\d{1,3}(?!\d|[个颗枚次回])", text)
    if len(values) == 1:
        n = int(values[0])
        if _UPPER.search(text) and not _LOWER.search(text):
            return lo, min(hi, n)
        if _LOWER.search(text) and not _UPPER.search(text):
            return max(lo, n), hi
    return ()


def parameters(text: str, kind: str) -> tuple[int, ...]:
    """Read a constraint only when units, operator and dimension agree."""
    if _UNCLEAR.search(text):
        return ()
    if kind in ("sum", "span"):
        return _interval(text, kind)
    amount = _single(_AMOUNT, text)
    if kind == "frequency":
        hits = _single(_HITS, text)
        if amount is None and re.search(r"每[个颗枚]红|红[色球号]?(?:全部|全都)", text):
            amount = 6
        if hits and amount and _LOWER.search(text) and not _UPPER.search(text):
            return amount, hits
    if kind == "overlap":
        if amount and _UPPER.search(text):
            return (amount,)
        if amount is None and _NONE.search(text) and not re.search(_NUM, text.replace("两两", "")):
            return (0,)
    if kind == "run" and _NONE.search(text):
        # A forbidden run of N balls admits at most N-1. A stated cap
        # already describes the maximum permitted length.
        length = _single(_LENGTH, text)
        if length is None and ("连续" in text or "超过" in text):
            length = amount
        if length and not _LOWER.search(text):
            return (length if _UPPER.search(text) or "超过" in text else length - 1,)
        if (amount == 1 or not re.search(_NUM, text)) and "连号" in text:
            return (1,)
    if _NONE.search(text) or _LOWER.search(text) or _UPPER.search(text):
        return ()
    if kind == "zones" and re.search("各|每个?区|平均|平分|均分", text):
        # Six balls in three equally sized groups.
        if (amount == 2 or re.search("平均|平分|均分|[一1]对", text)) and not re.search(r"[:比/]", text):
            return (2, 2, 2)
    if kind in ("odd", "small", "blue_odd"):
        if kind != "blue_odd" and _HALF.search(text) and not re.search("超过|低于|多于|不到", text):
            return (3,)
        left, right = ("小", "大") if kind == "small" else ("奇单", "偶双")
        a, b = (any(c in text for c in side) for side in (left, right))
        if a == b:
            return ()
        if kind == "blue_odd":
            return (int(a),)
        if amount is None and re.search("全[部都是选用]|只[用选取]", text):
            amount = 6
        if amount is not None and 0 <= amount <= 6:
            return (amount if a else 6 - amount,)
    return ()
