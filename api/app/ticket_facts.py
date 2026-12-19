"""Deterministic facts about a validated ticket and explicit single-pick requests."""

import re
import unicodedata
from dataclasses import dataclass
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .assistant_models import Candidate, DrawFrequencies


@dataclass(frozen=True, slots=True)
class TicketFacts:
    total: int
    span: int
    odd: int
    small: int
    zones: tuple[int, int, int]
    longest_run: int

    @property
    def odd_even(self) -> tuple[int, int]:
        return self.odd, 6 - self.odd

    @property
    def small_large(self) -> tuple[int, int]:
        return self.small, 6 - self.small


def ticket_facts(ticket: "Candidate") -> TicketFacts:
    # Candidate already guarantees six distinct, ascending reds in 01..33.
    reds = ticket.reds
    run = longest = 1
    for a, b in zip(reds, reds[1:]):
        run = run + 1 if b == a + 1 else 1
        longest = max(longest, run)
    first = sum(n <= 11 for n in reds)
    third = sum(n >= 23 for n in reds)
    return TicketFacts(sum(reds), reds[-1] - reds[0], sum(n % 2 for n in reds),
                       sum(n <= 16 for n in reds), (first, 6 - first - third, third), longest)


def frequency_ticket(stats: "DrawFrequencies", *, cold: bool = False,
                     large_first: bool = False) -> tuple[list[int], int]:
    """Rank each colour separately. Zero counts participate in cold picks."""
    def rank(counts: list[int]) -> list[int]:
        return sorted(range(1, len(counts) + 1),
                      key=lambda n: (counts[n - 1] if cold else -counts[n - 1], -n if large_first else n))

    return sorted(rank(stats.red_counts)[:6]), rank(stats.blue_counts)[0]


def _compact(text: str) -> str:
    return "".join(unicodedata.normalize("NFKC", text).split()).replace("∶", ":")


# Only a full, unambiguous top/bottom six plus one specifies an exact ticket.
# "取几个热号", questions about an individual ball, etc. are not rankings.
_EXTREME = r"(?:出现|开出)?(?:次数|频次|频率)?(最多|最高|最热|最少|最低|最冷)的?"
_RANKED = re.compile(
    rf"{_EXTREME}前?[6六][颗个枚]?红球?(?:和|与|加|另加|及|配|搭配|以及|[,、+])?"
    rf"(?:{_EXTREME})?[1一][颗个枚]?蓝球?"
)
_TIE = re.compile(r"(?:同频|同次数|次数相同|次数一样|频次相同|并列|同样多)(?:时|的|则|就)?,?"
                  r"(?:按|优先)?(?:取|选择?|排|用|挑)?较?([大小])")
_SOFT = re.compile(r"尽量|尽可能|最好|倾向|偏好|优先|不强求|不要求|不限制|不限|随意|随便|不一定|左右|上下|大约|附近|大概")
_NEGATED = re.compile(r"不要|不选|(?<![分特])别|不必|不用|不想|不是|无需|不能|禁止|避免|避开|排除|不含|没有|无")
_DISCUSSION = re.compile(
    r"为什么|如何|解释|分析|统计|有几期|多少[次期]|出现|开出|是多少|是否|是不是|上次|上一?[注组期]|历史|平均|均值"
    r"|这一?[注组](?!要求|必须|要|选|取)|\d+期[内里中]?(?:红球)?(?:和值|跨度|奇偶|大小|三区|连号|$)"
)


def frequency_order(question: str) -> tuple[bool, bool] | None:
    """Return (cold, large_first) only when all seven positions are specified."""
    line = _compact(question)
    match = _RANKED.search(line)
    if not match or (match[2] and match[2] != match[1]) or match[0].startswith(("最多", "最少")):
        return None
    prefix = re.split(r"[,。;!?]", line[:match.start()])[-1]
    if (_SOFT.search(prefix) or _NEGATED.search(prefix)
            or re.search(r"为什么|解释|统计|告诉我|分析", prefix)
            or re.match(r"是哪些|是什么|有哪些|是多少", line[match.end():])):
        return None
    tie = _TIE.search(line)
    return match[1] in ("最少", "最低", "最冷"), bool(tie and tie[1] == "大")


_NUM = r"[0-6零一二两三四五六]"
_SET = r"(?:必须|要求|一定)?要?(?:是|为|取|选|等于|:|=)?"
_RATIO = re.compile(
    rf"(奇偶|偶奇|单双|大小|小大|三区|3区)(?:分布)?(?:比(?:例)?)?{_SET}"
    rf"({_NUM})[:比/]({_NUM})(?:[:比/]({_NUM}))?(?!\d)"
)
_PAIR = re.compile(
    rf"(?<!\d)({_NUM})[个颗枚]?([奇偶单双大小])[数号]?(?:和|配|、)?({_NUM})[个颗枚]?([奇偶单双大小])[数号]?"
)
_ZONES = re.compile(rf"(?:[三3]区[均都各]|每个?区[均都各]?)(?:要求|要)?(?:取|选|有|来|分配)?({_NUM})(?!\d|[:比/])")
_ALL = re.compile(r"(?:红球(?:要求|要|必须)?(?:都|全|全部)|^全)(?:要|是|选|为|取)?([奇偶单双大小])")
_NONE = re.compile(r"(?:红球)?[一1][个颗枚]([奇偶单双大小])[数号]?(?:也|都)不(?:要|留|选|取|用|带)")
_BLUE = re.compile(rf"蓝球{_SET}([奇偶单双])(?:数|号)?")
_RANGE = re.compile(
    r"(和值|跨度)的?(?:范围|区间)?(?:必须|要求|要)?(?:控制|保持|限制|限定|固定)?(?:在|介于|从|是|为|等于|:|=)?"
    r"(\d{1,3})(?:(?:到|至|~|—|–|-|和)(\d{1,3}))?(?![\d.期次个到至~—–-]|以上|以下)"
)
_NO_RUN = re.compile(rf"(?:不要|不能|不许|不得|别|避免|避开|不含|没有|无)(?:有|出现|带|包含)?(?:({_NUM})个?)?连号")


def _number(value: str) -> int:
    return int(value) if value.isdecimal() else "零一二三四五六".index(value.replace("两", "二"))


def _check(ok: bool) -> None:
    if not ok:
        raise ValueError("候选与指定的选号条件不符")


def red_partitions(clause: str) -> list[tuple[str, int]]:
    """Normalize explicit complementary counts to the solver's odd/small axes."""
    if _SOFT.search(clause) or _DISCUSSION.search(clause) or _NEGATED.search(_NONE.sub("", clause)):
        return []
    counts = [(label, 6) for label in _ALL.findall(clause)]
    counts.extend((label, 0) for label in _NONE.findall(clause))
    for a, left, b, right in _PAIR.findall(clause):
        if left + right in ("奇偶", "偶奇", "单双", "双单", "大小", "小大"):
            counts.extend(((left, _number(a)), (right, _number(b))))
    return [("small" if label in "大小" else "odd", n if label in "奇单小" else 6 - n)
            for label, n in counts]


def validate_batch_request(question: str, tickets: list["Candidate"], stats: "DrawFrequencies") -> None:
    """Simple shared requirements only. Targeted and cross-ticket rules use solve_spec."""
    line = _compact(question)
    if re.search(r"(?:第[一二三四五1-5]|最后[一1]|[前后][两二三四2-4]|各[一1])[注组]|其中|分别", line):
        return
    for ticket in tickets:
        validate_ticket_request(question, ticket, stats)


def validate_ticket_request(question: str, ticket: "Candidate", stats: "DrawFrequencies") -> None:
    """Check explicit requirements against the ticket, never against model prose."""
    facts = ticket_facts(ticket)
    order = frequency_order(question)
    if order:
        _check((ticket.reds, ticket.blue) == frequency_ticket(stats, cold=order[0], large_first=order[1]))

    ratios = {"奇偶": facts.odd_even, "偶奇": facts.odd_even[::-1], "单双": facts.odd_even,
              "大小": facts.small_large[::-1], "小大": facts.small_large,
              "三区": facts.zones, "3区": facts.zones}
    counts = dict(zip("奇偶单双小大", facts.odd_even * 2 + facts.small_large))
    line = re.sub(rf"(?<=[奇偶单双大小数号]),(?={_NUM}[颗个枚]?[奇偶单双大小])", "、", _compact(question))
    for clause in re.split(r"[,。;!?]|并且|而且|并(?=解释|说明|说说)", line):
        # Do not turn commentary on the sample or an approximate preference
        # into a ticket constraint. A negative run limit has its own grammar.
        remaining = _NO_RUN.sub("", clause)
        if _SOFT.search(clause) or _DISCUSSION.search(remaining) or _NEGATED.search(remaining):
            continue
        for match in _NO_RUN.finditer(clause):
            _check(facts.longest_run < (_number(match[1]) if match[1] else 2))
        for name, a, b, c in _RATIO.findall(clause):
            requested = tuple(map(_number, a + b + c))
            actual = ratios[name]
            if len(actual) == len(requested):
                _check(sum(requested) > 0 and all(x * sum(requested) == y * 6
                                                 for x, y in zip(actual, requested)))
        for a, left, b, right in _PAIR.findall(clause):
            if left + right in ratios or right + left in ratios:
                _check(counts[left] == _number(a) and counts[right] == _number(b))
        for value in _ZONES.findall(clause):
            _check(facts.zones == (_number(value),) * 3)
        for kind in _ALL.findall(clause):
            _check(counts[kind] == 6)
        for kind in _BLUE.findall(clause):
            _check(ticket.blue % 2 == int(kind in "奇单"))
        for field, low, high in _RANGE.findall(clause):
            actual = facts.total if field == "和值" else facts.span
            _check(int(low) <= actual <= int(high or low))
