"""Bounded plain text at the opt-in question boundary, never used as an operation."""

import re
import unicodedata
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .assistant_models import DrawFrequencies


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
_COUNT_FIRST = re.compile(
    r"(?:开出|出现)(?:了|过)?\s*(\d+)\s*次的\s*(红球|蓝球)?\s*(\d{1,2})(?!\d)"
)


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
    for match in _GUARANTEE.finditer(plain):
        if not re.search(r"(?:不|无|没|不能|不会|无法|不能够|并非|不代表|并不意味着)$",
                         plain[:match.start()].rstrip()):
            raise ValueError("回答包含中奖承诺")
    def verify(colour: str, number: str, count: str) -> None:
        counts = stats.red_counts if colour == "红球" else stats.blue_counts
        if not 1 <= int(number) <= len(counts) or counts[int(number) - 1] != int(count):
            raise ValueError("回答中的开奖次数与核实数据不符")

    for colour, number, count in _FREQUENCY.findall(plain):
        verify(colour, number, count)
    # The live model can invert the requested format, e.g. “蓝球避开05，选
    # 近10期出现2次的09”. Resolve implicit colour within that sentence only.
    # Do not retroactively invalidate older conversation snapshots.
    if question:
        for sentence in re.split(r"[。；！？;\n]", plain):
            for match in _COUNT_FIRST.finditer(sentence):
                count, colour, number = match.groups()
                if not colour:
                    prior = re.findall("红球|蓝球", sentence[:match.start()])
                    if not prior:
                        raise ValueError("回答未注明球色，无法核实次数")
                    colour = prior[-1]
                verify(colour, number, count)
