"""Bounded plain text at the opt-in question boundary, never used as an operation."""

import re
import unicodedata
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .assistant_models import Candidate, DrawFrequencies


# Catch common accidental disclosures before spending a request. This is not
# a substitute for showing the exact text and obtaining per-send consent.
_PRIVATE = re.compile(
    r"@|(?:密码|口令|验证码|身份证|密钥|银行卡|手机号|邮箱|生日|出生日期)"
    r"|(?:sk[-_]|bearer\s+)[a-z0-9_.-]{8,}|api[ _-]?key|password"
    r"|(?<!\d)1[3-9]\d[ -]?\d{4}[ -]?\d{4}(?!\d)|\d{11,}"
    r"|(?:19|20)\d\d[-./年]\d{1,2}[-./月]\d{1,2}", re.I,
)
_LINK = re.compile(r"https?[:/]|www\.|://|<[^>]*>|\]\s*\(|javascript:|data:text/", re.I)
_GUARANTEE = re.compile(
    r"必中|稳赚|包中|百分之百中奖|100%中奖|(?:保证|确保|必定|一定)(?:能|会)?中奖"
    r"|(?:提高|提升|增加)(?:了|你的|您)?(?:中奖率|中奖概率|中奖几率)"
)
_FREQUENCY = re.compile(
    r"(红球|蓝球)\s*(\d+)\s*(?:(?:在)?(?:近|过去|最近)?\s*\d+\s*期(?:中|内)?)?"
    r"\s*(?:共|累计|总共)?\s*(?:出现|开出|抽出|出过)(?:了|过)?\s*(\d+)\s*次"
)

# New checks apply at delivery. Historical snapshots have no question and
# must remain readable using the checks in force when they were stored.
_WIN = r"(?:中奖|中得?(?:[一二三四五六]等奖|大奖)|中头奖)"
_ODDS = r"(?:中奖率|中奖的?(?:概率|几率|机会)|中奖可能性)"
_CERTAIN = r"(?:百分之百|100%)"
_LIVE_PROMISE = re.compile(
    _GUARANTEE.pattern
    + rf"|(?:保证|确保|承诺|一定|必定|肯定|稳)(?:你|您)?(?:能|会|可以)?{_WIN}"
    + rf"|{_CERTAIN}(?:的)?(?:概率|几率|能|会)?{_WIN}|{_ODDS}(?:高达|达到|是|为)?{_CERTAIN}"
    + rf"|(?:提高|提升|增加)(?:了)?(?:您|你|本注|这组号码)?的?{_ODDS}"
    + rf"|{_ODDS}(?:会|能|将|可以)?(?:显著|大幅)?(?:提高|提升|增加|翻倍)|更容易{_WIN}"
    + r"|(?:一定|必定|肯定|保证)(?:会|能)?(?:开出|出现)|必出"
)
_NEGATED = re.compile(
    r"(?:不|无|没|没有|不能|不会|无法|不能够|不可能|并非|不代表|不意味着|没有任何(?:策略|方法|组合))"
    r"(?:保证|承诺|让|使)?(?:你|您|它|这注|下一?期)?(?:因此|能|会|可以)?$"
)

_COUNT = r"(?:\d+|[零一二三四五六七八九十百两]{1,3})"
_WINDOW = rf"(?:在)?(?:近|过去|最近|这|本次)?(?P<size>{_COUNT})期(?:样本|开奖)?(?:中|内|里)?[,:]?"
_PREFIX_WINDOW = re.compile(rf"(?<!\d){_WINDOW}$")
_BALL = r"(?P<colour>红球|蓝球)?(?:号码)?(?P<number>\d+)"
_NUMBER_FIRST = re.compile(
    rf"(?<!\d){_BALL}号?(?: ?{_WINDOW}|在本次样本中)?(?:的|,|\()?(?:共计|共|累计|总共|合计)?"
    rf"(?:(?:出现|开出|抽出|出过|频次|次数)(?:了|过|次数)?(?:为|是|:)?|:)(?P<count>{_COUNT})次"
)
_COUNT_FIRST = re.compile(rf"(?:开出|出现)(?:了|过)?(?P<count>{_COUNT})次的是?{_BALL}")
_REPLACEMENT = re.compile(
    r"(?<![:比\d])(?:(红球|蓝球)(?:从|由)?)?(\d+)?(替换|更换|换|改|调整)(?:为|成|到)(红球|蓝球)?(\d+)(?![:比\d])"
)
_METRIC = re.compile(r"(?:和值|跨度|奇偶比|大小比|比例)(?:从|由)?$")


def _count(text: str) -> int:
    if text.isdecimal():
        return int(text)
    if text == "一百":
        return 100
    digits = "零一二三四五六七八九"
    tens, ten, units = text.replace("两", "二").partition("十")
    if not ten and len(tens) == 1:
        return digits.index(tens)
    if ten and len(tens) <= 1 and len(units) <= 1:
        return 10 * digits.index(tens or "一") + digits.index(units or "零")
    raise ValueError("回答中的次数格式不明")


def _screen(text: str) -> str:
    normalized = unicodedata.normalize("NFKC", text)
    if (not normalized.strip() or any(
            unicodedata.category(c) in ("Cc", "Cf", "Cs") and c != "\n" for c in normalized
    ) or _PRIVATE.search(normalized) or _LINK.search(normalized)):
        raise ValueError("请仅使用不含隐私信息或链接的纯文本")
    return normalized


def validate_question(text: str) -> str:
    if type(text) is not str or not 1 <= len(text) <= 256 or text != text.strip():
        raise ValueError("问题须为 1 至 256 字符")
    _screen(text)
    return text


def validate_answer(text: str, stats: "DrawFrequencies", question: str = "") -> None:
    if not 1 <= len(text) <= 320:
        raise ValueError("回答长度异常")
    plain = _screen(text)
    if len(question) >= 8 and question in text:
        raise ValueError("回答重复了问题原文")

    def check_promises(pattern: re.Pattern, words: str) -> None:
        for match in pattern.finditer(words):
            if not _NEGATED.search("".join(words[:match.start()].split())):
                raise ValueError("回答包含中奖承诺")

    def verify(colour: str, number: str, count: str) -> None:
        counts = stats.red_counts if colour == "红球" else stats.blue_counts
        if not 1 <= int(number) <= len(counts) or counts[int(number) - 1] != _count(count):
            raise ValueError("回答中的开奖次数与核实数据不符")

    # A new reply must also survive the snapshot reader, including claims
    # split across lines that the sentence-level checks below do not see.
    check_promises(_GUARANTEE, plain)
    for colour, number, count in _FREQUENCY.findall(plain):
        verify(colour, number, count)
    if not question:
        return
    check_promises(_LIVE_PROMISE, "".join(plain.split()))

    # The live model can invert the requested format, e.g. “蓝球避开05，选
    # 近10期出现2次的09”. Resolve implicit colour within that sentence only.
    for sentence in re.split(r"[。.!?;\n]", plain):
        # Keep "红球 02 10 期" from becoming a single long ball number.
        sentence = re.sub(r"(?<!\d) | (?!\d)", "", " ".join(sentence.split()))
        sentence = re.sub(r"(?<!\d)(\d+)号(红球|蓝球)", r"\2\1", sentence)
        for pattern in (_NUMBER_FIRST, _COUNT_FIRST):
            for match in pattern.finditer(sentence):
                prefix = sentence[:match.start()]
                colour = match["colour"]
                if not colour:
                    prior = re.findall("红球|蓝球", prefix)
                    if not prior:
                        raise ValueError("回答未注明球色，无法核实次数")
                    colour = prior[-1]
                window = _PREFIX_WINDOW.search(prefix)
                size = match.groupdict().get("size")
                if (size and _count(size) != stats.sample_size) or (
                        window and _count(window["size"]) != stats.sample_size):
                    raise ValueError("回答中的期数与核实范围不符")
                verify(colour, match["number"], match["count"])


def validate_edit_description(text: str, original: "Candidate", updated: "Candidate") -> None:
    """Check explicit replacement claims against the actual one-ball change."""
    removed = set(original.reds) - set(updated.reds)
    added = set(updated.reds) - set(original.reds)
    if len(removed) == len(added) == 1 and original.blue == updated.blue:
        colour, before, after = "红球", removed.pop(), added.pop()
    elif not removed and not added and original.blue != updated.blue:
        colour, before, after = "蓝球", original.blue, updated.blue
    else:
        raise ValueError("只允许更换一颗球")
    compact = "".join(unicodedata.normalize("NFKC", text).split()).replace("∶", ":")
    for match in _REPLACEMENT.finditer(compact):
        source, old, verb, target, new = match.groups()
        # Do not interpret a change in the sum or odd/even ratio as a ball.
        if not (source or target) and (
                _METRIC.search(compact[:match.start()]) or (not old and verb in ("调整", "改"))):
            continue
        if ((source and source != colour) or (target and target != colour)
                or (old and int(old) != before) or int(new) != after):
            raise ValueError("换球说明与候选不符")
