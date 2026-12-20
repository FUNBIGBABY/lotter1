"""Bind conditions to source clauses and separate ticket ordinals from quantities."""

import re
import unicodedata
from dataclasses import dataclass

from .assistant_text import _count
from .solve_models import SolveSpec
from .ticket_facts import red_partitions

# Keep the original text recoverable byte for byte. A comma inside a number
# list belongs with that list. Never discard user text at a split.
_EDGE = "，,；;。！？!?\n\r"
_BREAK = re.compile(r"(?<=[；;。！？!?\n])|(?<=[，,])(?!\s*\d)(?=\s*\S)")
_NUM = r"\d+|[零〇一二两三四五六七八九十百]+"
_TICKET = r"(?:个?(?:[注张份套]|组(?!合)|单(?!数|号|球|双|[0-6一二三四五六两]双))|个方案)"
_UNIT = re.compile(rf"({_NUM})\s*(期|{_TICKET})")
_POS = r"(?:\d{1,3}|[零〇一二两三四五六七八九十]{1,3})"
# Separate "第1、3注" from "第1注、3注". The latter can start a
# new quantity, so only consume a list before its first unit.
_INDEX = re.compile(rf"第({_POS}(?:(?:、|,|和|与|及|到|至|-|~)第?{_POS}){{0,5}}){_TICKET}")
_EDGE_INDEX = re.compile(
    rf"((?:最开头|最后|前|后|头|中间|头尾|首尾)(?:面)?的?{_POS}|(?:头尾|首尾|首|头|末|最后|中间)(?:那?[一1]|那)?){_TICKET}"
)
_REMAINING = re.compile(rf"(?:其余|其[他它]|剩下|剩余|还剩|另(?={_POS}))(?:未点名|没有点名)?[的那]?({_POS})?{_TICKET}")
_EXCEPTION = re.compile(
    rf"(?P<prefix>除[了去]?)?(?P<subject>{_INDEX.pattern}|{_EDGE_INDEX.pattern})(?(prefix)[以之]?|[以之除])外"
)
_PENDING = re.compile(
    rf"(?:哪|第几){_TICKET}.{{0,16}}(?:再|没|未|待|还|稍后|之后|确定|决定)"
    rf"|(?:待定|未定|没[有想]?定|没想好|先不定|先别定|稍后[再]?定|等我确认)"
    rf"|(?:先别|暂不|不要).{{0,8}}(?:定位置|定注序|指定|做决定)"
)
_REFERENT = re.compile(r"它|该号|此号|同一(?:个|颗)|这(?:个|颗|些|[一二两三四五六\d]个)(?:红|蓝|球|号)")
_PAIR = {"distinct_blue", "overlap"}
_SHARED = re.compile(rf"(?:每[一1]?|各|所有){_TICKET}|(?:都|全(?:部|体)?|一样|共同)")


def clauses(question: str) -> dict[str, str]:
    parts = (part for part in _BREAK.split(question) if part)
    return {str(i): part for i, part in enumerate(parts, 1)}


def excerpt(parts: dict[str, str], sources: list[int]) -> str:
    if len(sources) != len(set(sources)) or not 1 <= min(sources) <= max(sources) <= len(parts):
        raise ValueError("invalid source reference")
    # Multiple sources (e.g. a pronoun and its antecedent) must retain
    # everything between them, including any intervening negation.
    original = "".join(parts[str(i)] for i in range(min(sources), max(sources) + 1))
    quote = original.strip().strip(_EDGE).strip()
    if not quote or len(quote) > 160:
        raise ValueError("invalid source length")
    return quote


def _number(token: str) -> int:
    if token == "百":
        return 100
    if not token.isdecimal() and "十" not in token and "百" not in token:
        return int("".join(str(_count(c)) for c in token.replace("〇", "零")))
    return _count(token)


def _text(line: str) -> str:
    normalized = unicodedata.normalize("NFKC", line)
    return re.sub(r"\s+", "", re.sub(r"(?<=\d)\s+(?=\d)", "、", normalized))


@dataclass(frozen=True)
class Scope:
    targets: frozenset[int]
    rest: str


def scope(line: str, count: int, *, exceptions: bool = True) -> Scope:
    targets: set[int] = set()

    def add(match: re.Match) -> str:
        body = match[1]
        previous = 0
        for item in re.finditer(_POS, body):
            n = _number(item[0])
            if not 1 <= n <= count:
                raise ValueError("invalid ticket index")
            if previous and body[:item.start()].removesuffix("第").endswith(("至", "到", "-", "~")):
                if n < previous:
                    raise ValueError("invalid ticket range")
                targets.update(range(previous, n))
            targets.add(n)
            previous = n
        if re.match(r"(?:开始|起|往后)", match.string[match.end():]):
            targets.update(range(previous, count + 1))
        return " "

    def edge(match: re.Match) -> str:
        word = match[1]
        amount = re.search(_POS, word)
        ends = word.startswith(("头尾", "首尾"))
        n = _number(amount[0]) if amount else (2 if ends else 1)
        if not 1 <= n <= count:
            raise ValueError("invalid ticket subset")
        if ends or word.startswith("中间"):
            # A centered interval and an equal number from both edges
            # each have a unique interpretation only with the right parity.
            middle = count - n if ends else n
            if (count - middle) % 2:
                raise ValueError("ambiguous ticket subset")
            offset = (count - middle) // 2
            center = set(range(offset + 1, offset + middle + 1))
            targets.update(set(range(1, count + 1)) - center if ends else center)
        else:
            start = 1 if word.startswith(("首", "头", "前", "最开头")) else count - n + 1
            targets.update(range(start, start + n))
        return " "

    def complement(match: re.Match) -> str:
        excluded = scope(match["subject"], count, exceptions=False).targets
        if not excluded or len(excluded) >= count:
            raise ValueError("invalid exception")
        targets.update(set(range(1, count + 1)) - excluded)
        return " "

    text = _text(line)
    if exceptions:
        text = _EXCEPTION.sub(complement, text)
    rest = _EDGE_INDEX.sub(edge, _INDEX.sub(add, text))
    rest = _REMAINING.sub(" ", rest)
    return Scope(frozenset(targets), rest)


def explicit_positions(part: str) -> list[int]:
    """Only absolute ordinals are independent of an untrusted proposal's size."""
    text = _text(part)
    if (not _INDEX.search(text) or _EDGE_INDEX.search(text) or _REMAINING.search(text)
            or _EXCEPTION.search(text) or re.search(r"起|往后|开始|除外", text)):
        return []
    try:
        return sorted(scope(text, 5).targets)
    except ValueError:
        return []


def undecided(question: str) -> bool:
    return bool(_PENDING.search(_text(question)))


_STAGE = re.compile(rf"^(?:请|麻烦|帮我)?(先|然后|接着|接下来|再|随后)(?:给我|帮我)?(?:来|选|配|做|挑|生成|给|加)?({_POS}){_TICKET}")
_TOTAL = re.compile(rf"^(?:一共|共计|总共|合计|总计|共|加起来)(?:这)?({_POS}){_TICKET}(?=$|的|都|均|每|各|全|[红蓝])")
_PER_PERSON = re.compile(rf"(?:每人|每位|每个人|各自?)(?:都)?(?:要|来|选|配|做|给|拿)?({_POS}){_TICKET}")


def _totals(text: str):
    for match in _UNIT.finditer(text):
        if match[2] != "期" and not text[:match.start()].rstrip().endswith(
                ("第", "每", "任", "任意", "任何", "任选", "另", "其中")):
            yield _number(match[1])


def staged_targets(parts: dict[str, str]) -> dict[int, tuple[int, ...]]:
    """Add successive batches, checking totals on either side of the groups."""
    if len(parts) < 2:
        return {}
    totals = set()
    groups = {}
    used = 0
    for key, part in parts.items():
        text = _text(part).strip(_EDGE)
        if not (marker := _STAGE.match(text)):
            if total := _TOTAL.match(text):
                totals.add(_number(total[1]))
            elif not groups:
                # A preceding independent total must agree with the sum.
                rest = _REMAINING.sub(" ", _EDGE_INDEX.sub(" ", _INDEX.sub(" ", text)))
                totals.update(_totals(_PER_PERSON.sub("", rest)))
            continue
        if (marker[1] == "先") != (not groups):
            return {}
        size = _number(marker[2])
        if not size or used + size > 5:
            raise ValueError("invalid group size")
        groups[int(key)] = tuple(range(used + 1, used + size + 1))
        used += size
    if len(groups) < 2:
        return {}
    if totals and totals != {used}:
        raise ValueError("inconsistent total")
    return groups


def stages_match(question: str, spec: SolveSpec, evidence: list[str]) -> bool:
    """A staged ballot cannot become shared just because there is no ordinal."""
    parts = clauses(question)
    groups = staged_targets(parts)
    if not groups:
        return True
    spans = []
    end = 0
    current = ()
    for key, part in parts.items():
        if int(key) in groups:
            current = groups[int(key)]
        elif _TOTAL.match(_text(part).strip(_EDGE)) or re.search(rf"(?:每[一1]?|各|所有){_TICKET}", part):
            current = ()
        end += len(part)
        if current:
            spans.append((end - len(part), end, current))
        if part.rstrip().endswith(("。", "!", "！", "?", "？", ";", "；", "\n")):
            current = ()
    for rule, quote in zip(spec.rules, evidence):
        if rule.kind in _PAIR:
            continue
        # Evidence may start in a prior group when it includes a pronoun's
        # antecedent. Bind to the last clause, never to both groups.
        start = question.find(quote)
        if start < 0 or question.find(quote, start + 1) != -1:
            return False
        for lo, hi, targets in spans:
            if lo < start + len(quote) <= hi and rule.target not in targets:
                return False
    return True


def stated_count(rest: str) -> int | None:
    if "先" in rest and (groups := staged_targets(clauses(rest))):
        return sum(map(len, groups.values()))
    # A quantity per person describes a distribution. An explicit total
    # supplies the batch size. Never use the first person's share as it.
    totals = {_number(m[1]) for part in clauses(rest).values()
              if (m := _TOTAL.match(part.strip().strip(_EDGE)))}
    if len(totals) > 1:
        raise ValueError("conflicting totals")
    if totals and (shares := _PER_PERSON.findall(rest)):
        total = totals.pop()
        if any(not 1 <= _number(n) <= total for n in shares):
            raise ValueError("invalid per-person quantity")
        rest = _PER_PERSON.sub(" ", rest)
    return next(_totals(rest), None)


def explicit_count(question: str) -> int | None:
    # Do not evaluate relative positions against a guessed group size.
    rest = _INDEX.sub(" ", _text(question))
    rest = _REMAINING.sub(" ", _EDGE_INDEX.sub(" ", rest))
    return stated_count(rest)


def matching_units(rest: str, spec: SolveSpec, periods: int | None) -> bool:
    if undecided(rest):
        return False
    period = None
    count = stated_count(rest)
    for match in _UNIT.finditer(rest):
        prefix = rest[:match.start()].rstrip()
        n = _number(match[1])
        if match[2] == "期":
            if n == 1 and prefix.endswith(("上", "前")) and spec.needs_previous():
                continue
            if period is not None and period != n:
                return False
            period = n
    return (count is None or spec.count == count) and period == periods


def ball_values(fragment: Scope) -> set[int]:
    text = _UNIT.sub(" ", fragment.rest)
    text = re.sub(rf"(?:{_NUM})(?:次|回|区|连号|颗|枚|个)", " ", text)
    return {_number(token) for token in re.findall(_NUM, text)}


def bound_excerpt(parts: dict[str, str], sources: list[int], recipients: set[int],
                  count: int, values: list[int] | None) -> str:
    """Recover local context only when the same sentence supplies the missing subject."""
    quote = excerpt(parts, sources)
    fragment = scope(quote, count)
    needs_subject = (0 not in recipients and not fragment.targets and len(recipients) < count
                     and not _REMAINING.search(_text(quote)))
    needs_value = values and not ball_values(fragment).issuperset(values) and _REFERENT.search(quote)
    if not needs_subject and not needs_value:
        return quote
    # Stop at a sentence, a conflicting subject or a new universal quantifier.
    # No number, scope, polarity or value is copied into the model instruction.
    length = len(quote)
    for index in range(min(sources) - 1, 0, -1):
        part = parts[str(index)]
        length += len(part)
        if length > 160:
            break
        if part.rstrip().endswith(("。", "!", "！", "?", "？")):
            break
        prior = scope(part, count)
        if needs_subject and prior.targets:
            if not recipients.issubset(prior.targets):
                break
            needs_subject = False
        elif needs_subject and _SHARED.search(prior.rest):
            break
        if needs_value and (numbers := ball_values(prior)):
            if numbers != set(values):
                break
            needs_value = False
        if not needs_subject and not needs_value:
            return excerpt(parts, [index, *sources])
    return quote


_ORDERED = re.compile(r"依次|分别|按序|顺序|顺次|按次序|按.{1,48}(?:排|放)")
_LIST = re.compile(rf"(?:{_NUM})(?:(?:、|,|和|及|跟|与)(?:{_NUM})){{1,5}}(?!\d|[个注份组张次期])")
_MEASURES = {
    "span": re.compile(r"跨度|极差|最大.{0,12}最小.{0,8}差|最小.{0,12}最大.{0,8}差|最远.{0,8}差|首尾差"),
    "sum": re.compile(r"和值|总和|加起来|之和|红[球号色]的和(?=在|应|需|要|落|为|是|别|不|介|\d)"),
}
_BOUNDS = re.compile(r"(?<!\d)(\d{1,3})(?:到|至|[-~—–])(\d{1,3})(?!\d|期)")
_RELATION = re.compile(
    r"(?:和值|总和|之和|跨度|极差)(?:均|要|需|都|各|互相|两两|彼此|依次|必须|还|按|严格|从|由|逐注){0,6}"
    r"(?:不同|互?不相同|互异|不能重复|不重复|递[增减]|[升降]序|低到高|高到低|小到大|大到小)"
    rf"|(?:和值|总和|之和|跨度|极差)(?:必须|要|需|应当|一定要)?(?:[<>]|[大小高低等]于|超过|比)"
    rf"(?:第{_POS}|前一|后一|上[一1]?|下[一1]?|最后一|首|末|其他){_TICKET}"
    rf"|(?:[2-5两二三四五]{_TICKET}|各{_TICKET})(?:红球|红号)?的?(?:和值|总和|跨度|极差)(?:加起来|相加|合计|之和|总计)"
    rf"|第{_POS}{_TICKET}[^,;。!?]{{0,12}}(?:加上|减去|乘以|除以|[+×÷])第{_POS}{_TICKET}"
)
_FREE_ORDER = re.compile(rf"(?:先后|次序|顺序|注序)(?:都)?(?:随意|随便|不拘|不限|无所谓|不讲究|不重要)"
                         rf"|不分(?:先后|顺序)|(?:随便|随意|任意)哪{_TICKET}(?:用|放|配|选)哪"
                         rf"|哪{_TICKET}(?:用|放|配|选)哪.{{0,5}}(?:随意|随便|不限|都行)")
_ONE_EACH = re.compile(rf"[一1]{_TICKET}(?:用|放|配|选)({_NUM})")
_BLUE_MATH = re.compile(
    r"蓝(?:球|号|色)?(?:号码)?(?:的|之间|彼此|相互|互相|两两|都|各|要|必须|至少|分别){0,6}"
    r"(?:差值|距离|差距|相差|间隔|相隔|相减|相加|加起来|相乘|乘积|之和|绝对值|差[要在为值不大小<>＝=])"
)


def unsupported_relation(question: str) -> bool:
    """Only blue distinctness and red overlap can relate separate tickets."""
    line = _text(question)
    return bool(_RELATION.search(line) or _BLUE_MATH.search(line))


def _partitions_match(spec: SolveSpec, question: str) -> bool:
    # Use the original subjects, independently of which excerpts were cited.
    assigned = scope(question, spec.count).targets
    for part in clauses(question).values():
        fragment = scope(part, spec.count)
        line = fragment.rest.strip()
        if "蓝" in line or (not fragment.targets and spec.count > 1 and assigned and not _SHARED.search(line)):
            continue
        for kind, value in red_partitions(line):
            for target in fragment.targets or range(1, spec.count + 1):
                if not any(r.kind == kind and r.target in (0, target) and r.values == [value] and not r.soft
                           for r in spec.rules):
                    return False
    return True


def ordered_blues(question: str, count: int) -> list[int] | None:
    """Read an explicitly ordered list as a vector, retaining repeated numbers."""
    if count < 2:
        return None
    for sentence in re.split(r"[;。!?\n]", _text(question)):
        if "蓝" not in sentence or not _ORDERED.search(sentence) or _FREE_ORDER.search(sentence):
            continue
        # A separate red requirement in the same sentence must not mask
        # a self-contained blue sequence. Free-order qualifiers still win.
        for part in [sentence, *clauses(sentence).values()]:
            if "蓝" not in part or "红" in part or not _ORDERED.search(part):
                continue
            body = scope(part, count)
            if body.targets or re.search(r"随意|不限|任意|打乱|无所谓|不分|任选", body.rest):
                continue
            values = list(_LIST.finditer(body.rest))
            if len(values) == 1:
                numbers = [_number(n) for n in re.findall(_NUM, values[0][0])]
                if len(numbers) == count:
                    return numbers
    return None


def _free_order_matches(spec: SolveSpec, text: str) -> bool:
    """Swapping any two members of a free-order group must preserve their choices."""
    for sentence in re.split(r"[;。!?\n]", text):
        if "蓝" not in sentence or not _FREE_ORDER.search(sentence):
            continue
        positions = scope(sentence, spec.count).targets or range(1, spec.count + 1)
        # A fixed blue on another ticket must neither restrict this pool
        # nor disable the check. Compare the effective choices per member.
        domains = set()
        for i in positions:
            allowed = set(range(1, 17))
            for rule in spec.rules:
                if rule.target in (0, i) and rule.kind == "keep_blue":
                    allowed.intersection_update(rule.values)
            domains.add(frozenset(allowed))
        if len(domains) > 1:
            return False
        choices = [_number(m[1]) for m in _ONE_EACH.finditer(sentence)]
        if (len(choices) == len(set(choices)) == spec.count and "红" not in sentence
                and not re.search("尽量|最好|优先", sentence)):
            if domains != {frozenset(choices)} or not any(r.kind == "distinct_blue" and not r.soft for r in spec.rules):
                return False
    return True


def measures_match(spec: SolveSpec, question: str, blues: list[int] | None) -> bool:
    """A list of values is not a parity. Endpoints need a matching measurement."""
    if not _partitions_match(spec, question):
        return False
    if blues and not all(any(r.kind == "keep_blue" and r.target in (0, i) and r.values == [n]
                             for r in spec.rules) for i, n in enumerate(blues, 1)):
        return False
    text = _text(question)
    if spec.count > 1 and not _free_order_matches(spec, text):
        return False
    measures = [name for name, pattern in _MEASURES.items() if pattern.search(text)]
    if len(measures) != 1 or not _BOUNDS.search(text):
        return True
    # Only bind a bare range to a shared measurement when there is one
    # unambiguous dimension. Ignore ranges naming zones or pools of balls.
    name = measures[0]
    if not any(r.kind == name for r in spec.rules):
        return False
    for part in clauses(question).values():
        fragment = scope(part, spec.count)
        if not fragment.targets or re.search(r"区|小号|大号|号段|期|范围内|选出|球池", fragment.rest):
            continue
        ranges = _BOUNDS.findall(fragment.rest)
        if len(ranges) != 1 or (not _MEASURES[name].search(fragment.rest)
                                and re.search(r"[红蓝]|[个颗枚]", fragment.rest)):
            continue
        bounds = list(map(int, ranges[0]))
        for position in fragment.targets:
            if not any(r.kind == name and r.target in (0, position) and r.values == bounds for r in spec.rules):
                return False
    return True


def targets_match(spec: SolveSpec, evidence: list[str], required: frozenset[int], blues: list[int] | None,
                  *, verified: set[int] | None = None) -> bool:
    """An explicit index must survive, and stay paired with its own source."""
    addressed = set()
    for i, (rule, quote) in enumerate(zip(spec.rules, evidence)):
        fragment = scope(quote, spec.count)
        positions = fragment.targets
        if rule.kind in _PAIR:
            # Only whole-group relationships are representable. Check
            # within the relevant clause, not unrelated adjacent subjects.
            for part in clauses(quote).values():
                candidate = scope(part, spec.count)
                if (1 < len(candidate.targets) < spec.count and
                        re.search(r"重复|重[叠合号样]|互异|各不相同|不同|一样|相同", candidate.rest) and
                        not re.search(r"两两|任意|所有|每两|任何", candidate.rest)):
                    return False
            continue
        if rule.target:
            addressed.add(rule.target)
            if rule.target not in positions and required:
                if verified and i in verified:
                    # A quote may also contain the ordinal being changed.
                    # Use surviving targets proved by per-ticket comparison.
                    continue
                if blues and rule.kind == "keep_blue" and rule.values == [blues[rule.target - 1]]:
                    continue
                # Equivalent spellings of a shared rule may enumerate all
                # tickets instead of using the single shared target.
                peers = {r.target for r, q in zip(spec.rules, evidence)
                         if q == quote and r.kind == rule.kind and r.soft == rule.soft and r.values == rule.values}
                expected = set(range(1, spec.count + 1))
                if remaining := _REMAINING.search(_text(quote)):
                    expected -= required
                    if remaining[1] and _number(remaining[1]) != len(expected):
                        return False
                elif positions:
                    return False
                if peers != expected:
                    return False
        elif positions:
            if len(positions) == spec.count and verified and i in verified:
                addressed.update(positions)
            elif len(positions) != spec.count and not _SHARED.search(fragment.rest):
                return False

    return required.issubset(addressed)
