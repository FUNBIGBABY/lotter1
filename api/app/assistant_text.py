"""Bounded plain text at the opt-in question boundary, never used as an operation."""

import re
import unicodedata
from typing import TYPE_CHECKING

from .ticket_facts import ticket_facts

if TYPE_CHECKING:
    from .assistant_analysis import DrawAnalysis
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
    r"(?:不|无|没|未曾?|没有|不能|不会|无法|不能够|不可能|并非|不代表|不意味着|没有任何(?:策略|方法|组合))"
    r"(?:(?:保证|承诺|确保)中奖(?:或(?:者)?|及|、|和))?"
    r"(?:保证|承诺|让|使)?(?:你|您|它|这注|下一?期)?(?:因此|能|会|可以)?$"
)
_REVERSED_NEGATION = re.compile(r"(?:不是|并非|绝非|不能|不会|不可能|不|未曾?|没有|没)$")
# Tool comments otherwise reject even the bare word 中奖率. Exempt only
# complete disclaimers from that keyword check, never from validate_answer.
_DISCLAIMER = re.compile(
    rf"(?:不|未曾?|不能|不会|无法|没有)(?:(?:保证|承诺|确保)中奖(?:或(?:者)?|及|、|和))?"
    rf"(?:提高|提升|增加){_ODDS}"
)
_ASK_PICK = re.compile(
    r"(?:给我|提供|生成|推荐|来|挑|配|凑|选择?|换|想要|求|预测)(?:个|出|最有可能的?|概率最高的?)?[一1][注组期]"
    r"|(?:pick|generate)(?:a)?new"
)
_DECLINE_PICK = re.compile(
    r"(?:无需|不必|不想|不用|不需要|不要|不能|请勿|别)(?:再|帮我|给我)?(?:给|配|挑|凑|生成|选|推荐|提供|换|预测|来)"
    r"|只(?:解释|说明|分析|说理由)"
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


def without_disclaimer(compact: str) -> str:
    return _DISCLAIMER.sub("", compact)


def asks_for_ticket(text: str) -> bool:
    """Do not rescue a model's unsolicited ticket on a text-only task."""
    line = "".join(unicodedata.normalize("NFKC", text).lower().split())
    return not _DECLINE_PICK.search(line) and bool(_ASK_PICK.search(line))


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


class UnsafeText(ValueError):
    """Treat malformed or private text as an invalid envelope, never as a recoverable claim."""


def _screen(text: str) -> str:
    normalized = unicodedata.normalize("NFKC", text)
    if (not normalized.strip() or any(
            unicodedata.category(c) in ("Cc", "Cf", "Cs") and c != "\n" for c in normalized
    ) or _PRIVATE.search(normalized) or _LINK.search(normalized)):
        raise UnsafeText("请仅使用不含隐私信息或链接的纯文本")
    return normalized


def validate_question(text: str, *, agent: bool = False) -> str:
    limit = 2000 if agent else 256
    if type(text) is not str or not 1 <= len(text) <= limit or text != text.strip():
        raise ValueError(f"问题须为 1 至 {limit} 字符")
    _screen(text)
    return text


def validate_answer(text: str, stats: "DrawFrequencies", question: str = "", *, agent: bool = False) -> None:
    plain = screen_answer(text, question, agent=agent)
    validate_counts(plain, stats, question)


def screen_answer(text: str, question: str, *, agent: bool) -> str:
    """Safety checks must run before any recoverable numeric mismatch."""
    if not 1 <= len(text) <= (2000 if agent else 320):
        raise UnsafeText("回答长度异常")
    plain = _screen(text)
    if len(question) >= 8 and question in text:
        raise UnsafeText("回答重复了问题原文")

    def check_promises(pattern: re.Pattern, words: str) -> None:
        for match in pattern.finditer(words):
            prior = "".join(words[:match.start()].split())
            denied = _NEGATED.search(prior)
            if not denied or (question and _REVERSED_NEGATION.search(prior[:denied.start()])):
                raise ValueError("回答包含中奖承诺")

    # A new reply must also survive the snapshot reader, including claims
    # split across lines that the sentence-level checks below do not see.
    check_promises(_GUARANTEE, plain)
    if question:
        check_promises(_LIVE_PROMISE, "".join(plain.split()))
    return plain


def validate_counts(plain: str, stats: "DrawFrequencies", question: str) -> None:
    def verify(colour: str, number: str, count: str) -> None:
        counts = stats.red_counts if colour == "红球" else stats.blue_counts
        if not 1 <= int(number) <= len(counts) or counts[int(number) - 1] != _count(count):
            raise ValueError("回答中的开奖次数与核实数据不符")

    for colour, number, count in _FREQUENCY.findall(plain):
        verify(colour, number, count)
    if not question:
        return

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


# Only a new, explicitly authorized analysis has enough facts for these
# checks. Keep the persisted, question-free history readable as before.
_SUMMARY_VALUE = r"(?:平均值?|均值|最高值?|最大值?|最低值?|最小值?)"
_VALUE = r"(?:约为|大约|为|是|:|约|达|等于|为约)?"
_DISTRIBUTION = re.compile(
    rf"(?P<before>{_SUMMARY_VALUE})?(?:红球)?(?P<field>和值|跨度)(?:的)?"
    rf"(?P<after>{_SUMMARY_VALUE})?{_VALUE}(?P<number>\d+(?:\.\d+)?)"
)
_RANGE = re.compile(rf"(和值|跨度)(?:的)?(?:范围|区间)?(?:在|介于|从)?{_VALUE}(\d+)(?:到|至|~|—|–|-|和)(\d+)")
_RATIO = re.compile(
    rf"(奇偶|单双|偶奇|大小|小大|三区|3区)(?:分布)?(?:比(?:例)?)?{_VALUE}(\d+)(?:比|:|/)(\d+)(?:(?:比|:|/)(\d+))?"
)
_EVENT = re.compile(
    rf"(连号|重号)(?:的)?(?:期数|次数|期对数|出现|开出|共计|合计|有|共|为|:|了|的)*"
    rf"(?P<count>{_COUNT})(?:/(?P<denominator>{_COUNT})|期|对|次)"
)
_EVENT_BEFORE = re.compile(rf"(?P<count>{_COUNT})(?:期|对(?:相邻期)?)(?:含有|含|有|出现了?|开出)(连号|重号)")
_SAMPLE_SIZE = re.compile(rf"(?:样本(?:数|量)?|(?<!未)(?:已)?核实)(?:了|为|有|共|只有|仅|:)*({_COUNT})期")
_ADJACENT = re.compile(rf"(?:可比(?:较)?(?:的)?(?:相邻)?(?:期对数)?|可对比)(?:为|有|共|:)*({_COUNT})对")
_REPEAT_BALLS = re.compile(rf"重号\s*(?:出现|合计|共计|共有|为|有|共|:|：)?\s*({_COUNT})\s*[个枚颗]")
_REPEAT_CLAUSE = re.compile(r"(?:^|(?<=[，,。；;、\n]))[ \t]*" + _REPEAT_BALLS.pattern + r"(?=\s*[,，。；;、\n]|$)")
_HISTORY_FIELD = re.compile(
    rf"(?:最近|近|过去|这)({_COUNT})期(?:内|中|的|里|,)*(?:红球)?(?:{_SUMMARY_VALUE})?"
    r"(?:和值|跨度|奇偶|连号|重号|小大|大小|三区)"
)
_TARGET = re.compile(
    rf"(?P<history>历史|样本|统计|({_COUNT})期)|(?P<old>原注|上一?[注组]|之前的号码|原号码|更换前|调整前)"
    r"|(?P<new>这[一]?[注组]|本注|候选|新号码|新注|更换后|调整后)"
)
_SPOKEN_RATIO = re.compile(
    r"(?<!\d)([0-6零一二两三四五六])个?([奇偶单双大小])[数号]?[和、,]?([0-6零一二两三四五六])个?([奇偶单双大小])[数号]?"
)
_BALL_PAIR = re.compile(r"(?<!\d)(\d{1,2})号?[、和与及-](?:红球)?(\d{1,2})号?(?:是|为|构成|形成|组成)(?:一对)?(连号|同尾)")
_TICKET_GROUP = re.compile(r"(没有|无|有|含有)(连号|同尾)(?!期|的期|的概率)")
_FREQUENCY_RANK = re.compile(
    rf"(红球|蓝球)(\d{{1,2}})号?(?:按?(?:开出次数|频次|次数))?(?:并列)?排[名在]?第({_COUNT})"
)
_ITEM = r"(?:红球|蓝球)?\d{1,2}号?"
_GROUP = re.compile(rf"(?<!\d){_ITEM}(?:[、/,和与及]{_ITEM})*(?!\d)")
_GROUP_COUNT = re.compile(
    rf"(?:等)?\(?[各均皆都]?(?:(?:出现|开出|抽出|出过|频次|次数)(?:了|过|次数)?(?:为|是|:)?[各均]?)?"
    rf"(?P<count>{_COUNT})次"
)
_ABSENT = re.compile(r"\(?[均皆都]?(?:从未|未曾|未|没有|没)(?:出现|开出|出|开)(?!连号|重号)")
_RANK_BEFORE = re.compile(r"(最高|最多|最低|最少)(?:次数|频次|频率)?的?(?:红球|蓝球|号码)?(?:为|是|:)?$")
_RANK_AFTER = re.compile(r"的?(?:出现|开出)?(?:次数|频次|频率)?(?:并列)?(最高|最多|最低|最少)")
_OTHER_METRIC = re.compile(r"和值|跨度|连号|重号|奇偶|单双|大小|小大|三区|3区|比例|比值|期号|时间|时刻|均值")


def _grouped_counts(compact: str, stats: "DrawFrequencies") -> None:
    """A parenthesized or shared count must hold for every ball in its group."""
    for sentence in re.split(r"[。!?;\n]", compact):
        for group in _GROUP.finditer(sentence):
            prefix, suffix = sentence[:group.start()], sentence[group.end():]
            count, absent = _GROUP_COUNT.match(suffix), _ABSENT.match(suffix)
            after = suffix[count.end():].removeprefix(")") if count else suffix
            rank = _RANK_BEFORE.search(prefix) or _RANK_AFTER.match(after)
            if not (count or absent or rank):
                continue
            # A nearby red-ball heading may also introduce sums, ratios
            # or times. Never reinterpret those numbers as ball IDs.
            if not group[0].startswith(("红球", "蓝球")):
                clause = re.split(r"[,红蓝]", prefix)[-1]
                if _OTHER_METRIC.search(clause) or re.search(r"\d[.:比~—–-]$", prefix):
                    continue
            colours = re.findall("红球|蓝球", prefix)
            colour = colours[-1] if colours else None
            for explicit, item in re.findall(r"(红球|蓝球)?(\d+)", group[0]):
                colour = explicit or colour
                if not colour:
                    # Without a colour this may describe a different quantity.
                    break
                counts = stats.red_counts if colour == "红球" else stats.blue_counts
                number = int(item)
                extreme = max if rank and rank[1] in ("最高", "最多") else min
                if rank and suffix.startswith("次"):
                    # “频次最高为5次” describes the count itself.
                    valid = number == extreme(counts)
                else:
                    valid = (1 <= number <= len(counts)
                             and (not count or counts[number - 1] == _count(count["count"]))
                             and (not absent or counts[number - 1] == 0)
                             and (not rank or counts[number - 1] == extreme(counts)))
                if not valid:
                    raise ValueError("回答中的分组频次与核实数据不符")


def clarify_repeat_unit(text: str, data: "DrawAnalysis") -> str:
    """We know how many adjacent pairs overlap, not the total number of repeated balls."""
    repeated, total = data.repeat

    def clarify(match: re.Match) -> str:
        if not total or _count(match[1]) != repeated:
            raise ValueError("重号统计无法核实")
        return f"有 {repeated} 对相邻期出现重号"

    # Repair only a standalone aggregate with the exact checked numerator.
    # Per-draw claims, e.g. “每期重号有两个”, are never supported by this data.
    return _REPEAT_CLAUSE.sub(clarify, text)


def validate_analysis(text: str, stats: "DrawFrequencies", data: "DrawAnalysis", candidate: "Candidate | None",
                      previous: "Candidate | None") -> None:
    """Verify common explicit claims, without treating candidate shapes as historical aggregates."""
    compact = "".join(unicodedata.normalize("NFKC", text).split()).replace("∶", ":")
    size = stats.sample_size
    _grouped_counts(compact, stats)

    def check(valid: bool) -> None:
        if not valid:
            raise ValueError("回答中的形态统计与本次核实数据不符")

    def event(name: str, count: str, denominator: str | None = None) -> None:
        expected, total = (data.consecutive, size) if name == "连号" else data.repeat
        check(total > 0 and _count(count) == expected and (not denominator or _count(denominator) == total))

    def ticket_at(start: int, *, six_balls: bool = False):
        # A follow-up may describe the quoted pick, even when no new pick
        # is requested. Explicit sample references always take precedence.
        sentence = re.split("[。!?;]", compact[:start])[-1]
        targets = list(_TARGET.finditer(sentence))
        if not targets:
            return (candidate or previous) if six_balls else None
        if targets[-1]["history"]:
            return None
        return previous if targets[-1]["old"] else candidate or previous

    check(not re.search(rf"遗漏(?:了|已|为|达|:)*{_COUNT}期", compact))
    check(not _REPEAT_BALLS.search(compact) and not re.search(rf"{_COUNT}[个枚颗]重号", compact))
    for count in _HISTORY_FIELD.findall(compact):
        check(_count(count) in (size, size + data.skipped))
    for count in _SAMPLE_SIZE.findall(compact):
        check(_count(count) == size)
    for count in re.findall(rf"(?:跳过|未核实)(?:了|有|共|:)*({_COUNT})期", compact):
        check(_count(count) == data.skipped)
    for count in re.findall(rf"断档(?:了|有|共|:)*({_COUNT})处", compact):
        check(_count(count) == data.gaps)
    for count in _ADJACENT.findall(compact):
        check(_count(count) == data.repeat[1])
    for match in _EVENT.finditer(compact):
        event(match[1], match["count"], match["denominator"])
    for match in _EVENT_BEFORE.finditer(compact):
        if not _EVENT.match(compact, match.start(2)):
            event(match[2], match["count"])
    for field, low, high in _RANGE.findall(compact):
        check((int(low), int(high)) == (data.sum if field == "和值" else data.span)[:2])
    for match in _DISTRIBUTION.finditer(compact):
        summary = data.sum if match["field"] == "和值" else data.span
        which = match["before"] or match["after"]
        if which:
            index = 0 if which.startswith(("最低", "最小")) else 1 if which.startswith(("最高", "最大")) else 2
            check(float(match["number"]) == summary[index])
        elif ticket := ticket_at(match.start(), six_balls=candidate is not None):
            check(float(match["number"]) == (sum(ticket.reds) if match["field"] == "和值"
                                             else ticket.reds[-1] - ticket.reds[0]))
    for match in _RATIO.finditer(compact):
        name, a, b, c = match.groups()
        values = (int(a), int(b), int(c)) if c else (int(a), int(b))
        odd_even, small_large, zones = data.odd_even, data.small_large, data.zones
        if ticket := ticket_at(match.start(), six_balls=sum(values) == 6):
            facts = ticket_facts(ticket)
            odd_even, small_large, zones = facts.odd_even, facts.small_large, facts.zones
        actual = {
            "奇偶": odd_even, "单双": odd_even, "偶奇": odd_even[::-1],
            "大小": small_large[::-1], "小大": small_large, "三区": zones, "3区": zones,
        }[name]
        check(len(actual) == len(values) and sum(values) > 0 and all(
            a * sum(values) == b * sum(actual) for a, b in zip(actual, values)))
    # A text-only follow-up can still make a claim about a signed ticket.
    # Leave historical observations and hypothetical changes alone.
    for pattern in (_SPOKEN_RATIO, _BALL_PAIR, _TICKET_GROUP):
        for match in pattern.finditer(compact):
            ratio = pattern is _SPOKEN_RATIO
            ticket = ticket_at(match.start(), six_balls=ratio and _count(match[1]) + _count(match[3]) == 6)
            clause = re.split(r"[,。!?;]", compact[:match.start()])[-1]
            if not ticket or re.search("不|没|如果|若|想要|可以|建议|改成|换成|要求|避免|未必|是否", clause):
                continue
            if ratio:
                a, left, b, right = match.groups()
                if left + right in ("奇偶", "偶奇", "单双", "双单", "小大", "大小"):
                    facts = ticket_facts(ticket)
                    expected = facts.small_large if left in "大小" else facts.odd_even
                    check((_count(a), _count(b)) == (expected if left in "奇单小" else expected[::-1]))
            elif pattern is _BALL_PAIR:
                x, y = int(match[1]), int(match[2])
                check(x != y and x in ticket.reds and y in ticket.reds)
                check(abs(x - y) == 1 if match[3] == "连号" else x % 10 == y % 10)
            else:
                present = (ticket_facts(ticket).longest_run > 1 if match[2] == "连号"
                           else len({n % 10 for n in ticket.reds}) < 6)
                check(present == (match[1] in ("有", "含有")))
    for colour, number, rank in _FREQUENCY_RANK.findall(compact):
        counts = stats.red_counts if colour == "红球" else stats.blue_counts
        check(1 <= int(number) <= len(counts))
        check(_count(rank) == 1 + sum(hits > counts[int(number) - 1] for hits in counts))
