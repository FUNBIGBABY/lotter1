"""Partial numerical evidence, separate from the executable literal grammar."""

import re

from .plan_sources import _BOUNDS, _MEASURES, _NUM, _number

_AMOUNT = re.compile(rf"({_NUM})[个颗枚](?!区)")
_HITS = re.compile(rf"({_NUM})[次回]")
_LENGTH = re.compile(rf"({_NUM})[个颗枚]?连")
_HALF = re.compile(r"平分|均分|对半|一半|半数|各半|半壁")
_UPPER = re.compile(r"最多|至多|不超过|不多于|不得超过|不能超过|不要超过|上限|以内|以下")
_LOWER = re.compile(r"至少|最少|不低于|不少于|下限|以上|及以上")
_NONE = re.compile(r"不能|不准|不得|不许|不要|(?<!分)别|没(?!事|关系|问题)|禁止|避免|不重|不撞|无|不行|不出|不出现")
_UNCLEAR = re.compile(r"不必|不用|不是|无需|不能不|不一定|不要求|或者|除外")
_NEGATED = re.compile(r"不|(?<!分)别|禁止|避[免开]|排除|无[须需]")
_RATIO = re.compile(r"(?<!\d)([0-6零一二两三四五六])[:比/]([0-6零一二两三四五六])[:比/]([0-6零一二两三四五六])(?!\d)")
_PAIR = re.compile(r"(奇偶|偶奇|单双|双单|大小|小大)(?:比例|比率|比)?(?:必须|尽量|一定|要)?(?:按|为|是|等于|:)?"
                   r"([0-6零一二两三四五六])[:比/]([0-6零一二两三四五六])(?:分配|安排)?$")
_COMPARISON = re.compile(r"(?:和值|总和|跨度|极差)(?:必须|尽量|一定|得|要|需要)?"
                         r"(?:(为|是|等于|正好|恰好|刚好|=)|(不(?:能|得|许|要)?)?(高于|大于|高过|超过|低于|小于|低过|少于|>|<))"
                         r"(\d{1,3})$")
_CAP = re.compile(r"连号(?:长度)?(?:最多|至多|不(?:能|得|要)?超过|上限为?)([二两三四五六2-6])[个颗枚]?$")
_ADJACENT = re.compile(r"(?:不能|不许|不要|不得|别|禁止|避免)(?:有|出现)?([二两三四五六2-6])[个枚颗]紧?挨(?:着|在一起)$")
_ZONE = re.compile(r"^(?:红[球号色]的?)?(?:(头|首|前|第?[一1])|(中间?|第?[二2])|(后|末|最后[一1]?|第?[三3]))区")
_COUNTS = re.compile(r"(?<!\d)([0-6零一二两三四五六])[个枚颗]?(?:、|,|:|比|/)([0-6零一二两三四五六])"
                     r"[个枚颗]?(?:、|,|:|比|/)([0-6零一二两三四五六])[个枚颗]?(?!\d)")


def distribution_values(text: str) -> tuple[int, ...]:
    """Only the three counts, never endpoints or an incidental ball list."""
    if re.search(r"蓝|球号|保留|排除|号段|范围|[至到~-]", text):
        return ()
    sequences = _COUNTS.findall(text)
    if len(sequences) == 1:
        amounts = tuple(_number(n) for n in sequences[0])
        if sum(amounts) == 6:
            return amounts
    units = _AMOUNT.findall(text)
    if len(units) == 3 and all(len(n) == 1 for n in units):
        amounts = tuple(_number(n) for n in units)
        if sum(amounts) == 6:
            return amounts
    return ()


def zone_counts(parts: list[str]) -> tuple[int, ...]:
    """Match a distribution by named region, independently of mention order."""
    amounts = {}
    for part in parts:
        tag = _ZONE.match(part)
        amount = _single(_AMOUNT, part)
        if not tag or amount is None or _LOWER.search(part) or _UPPER.search(part):
            return ()
        amounts[tag.lastindex] = amount
    return tuple(amounts[i] for i in (1, 2, 3)) if len(amounts) == 3 else ()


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
        # The sum and span are integers. Negation reverses a strict
        # comparison and includes its endpoint.
        if m := _COMPARISON.search(text):
            if _NEGATED.search(text[:m.start()]):
                return ()
            if m[1]:
                return max(lo, n), min(hi, n)
            above = m[3] in ("高于", "大于", "高过", "超过", ">")
            step = 0 if m[2] else 1
            if above != bool(m[2]):
                return max(lo, n + step), hi
            return lo, min(hi, n - step)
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
    # Six red balls is a population, not an additional requested subset.
    amounts = _AMOUNT.findall(text)
    if kind in ("small", "odd", "frequency") and len(amounts) == 2 and amounts.count("六") + amounts.count("6") == 1:
        amount = _number(next(n for n in amounts if n not in ("六", "6")))
    else:
        amount = _single(_AMOUNT, text)
    if kind == "frequency":
        hits = _single(_HITS, text)
        if amount is None and _HALF.search(text) and "红" in text:
            amount = 3
        if amount is None and re.search(r"每[个颗枚]红|红[色球号]?(?:全部|全都)", text):
            amount = 6
        if hits and amount and _LOWER.search(text) and not _UPPER.search(text):
            return amount, hits
    if kind == "overlap":
        if amount and _UPPER.search(text):
            return (amount,)
        if amount is None and _NONE.search(text) and not re.search(_NUM, text.replace("两两", "")):
            return (0,)
    if kind == "run" and _UPPER.search(text) and not _LOWER.search(text):
        if m := _CAP.search(text):
            if _NEGATED.search(text[:m.start()]):
                return ()
            return (_number(m[1]),)
        if not _NEGATED.search(text) and (length := _single(_LENGTH, text)):
            return (length,)
    if kind == "run" and _NONE.search(text):
        if m := _ADJACENT.search(text):
            return (_number(m[1]) - 1,)
        # A forbidden run of N balls admits at most N-1. A stated cap
        # already describes the maximum permitted length.
        length = _single(_LENGTH, text)
        if length is None and ("连续" in text or "超过" in text):
            length = amount
        if length and "以上" in text and "不行" in text:
            return (length - 1,)
        if length and not _LOWER.search(text):
            return (length if _UPPER.search(text) or "超过" in text else length - 1,)
        if (amount == 1 or not re.search(_NUM, text)) and "连号" in text:
            return (1,)
    if _NONE.search(text) or _LOWER.search(text) or _UPPER.search(text):
        return ()
    if kind == "zones" and (ratio := _RATIO.search(text)):
        return tuple(_number(n) for n in ratio.groups())
    if kind == "zones" and (values := distribution_values(text)):
        return values
    if kind == "zones" and re.search("各|每个?区|平均|平分|均分", text):
        # Six balls in three equally sized groups.
        if (amount == 2 or re.search("平均|平分|均分|[一1]对", text)) and not re.search(r"[:比/]", text):
            return (2, 2, 2)
    if kind in ("odd", "small", "blue_odd"):
        if kind != "blue_odd" and (m := _PAIR.search(text)) and (kind == "small") == ("大" in m[1]):
            if _NEGATED.search(text[:m.start()]):
                return ()
            # Keep the order of the named categories. Ratios such as 2:1
            # refer to a partition of all six reds, not two chosen balls.
            a, b = _number(m[2]), _number(m[3])
            if a + b and 6 * a % (a + b) == 0:
                n = 6 * a // (a + b)
                return (n if m[1][0] in "奇单小" else 6 - n,)
            return ()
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
