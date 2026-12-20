"""Check the user's side of a plan, including clauses we cannot translate.

A clue can disprove coverage. It cannot create a rule, supply a guessed
number, or make an unverified interpretation appear verified in the UI.
"""

import re
from dataclasses import dataclass

from .plan_context import Context
from .plan_facts import Fact, SourceFacts, _CONDITIONAL, _MUST, _NO_REPEAT, _SOFT, _coverage, shared_scope
from .plan_quantities import parameters
from .plan_sources import (_BOUNDS, _EDGE, _FREE_ORDER, _MEASURES, _NUM, _ONE_EACH, _TOTAL, _UNIT,
                           _text, clauses, scope)
from .solve_models import SolveSpec


@dataclass(frozen=True, slots=True)
class Clue:
    kinds: tuple[str, ...]
    number: int | None = None


@dataclass(frozen=True, slots=True)
class Item:
    """A question to verify, never a directive. One clause can supply many."""

    source: int
    clue: Clue
    targets: tuple[int, ...]
    soft: bool | None
    values: tuple[int, ...] = ()
    antecedent: int | None = None
    linked: tuple[int, ...] = ()

    def hint(self) -> dict:
        result = dict(source=self.source, kinds=self.clue.kinds)
        if self.targets:
            result["targets"] = self.targets
        if self.clue.number is not None:
            result["number"] = self.clue.number
        if self.soft is not None:
            result["soft"] = self.soft
        if self.values:
            result["values"] = self.values
        if self.antecedent:
            result["antecedent"] = self.antecedent
        if self.linked:
            result["linked"] = self.linked
        return result

    def matches(self, fact: Fact, target: int) -> bool:
        return (fact.kind in self.clue.kinds and (self.targets in ((), (0,)) or target in self.targets)
                and (self.clue.number is None or self.clue.number in fact.values)
                and (self.soft is None or self.soft == fact.soft)
                and (not self.values or self.values == fact.values))


# These indicate a dimension, not its value. A single clause can refer
# to several dimensions, including ones that the literal parser missed.
_METRICS = {
    **_MEASURES,
    "zones": re.compile(r"[三3]个?区|区间比|各区|每个?区"),
    "run": re.compile(r"连号|[二两三四五六2-6]连(?!续)|相邻|挨[着在]|连续[的数号二两三四五六2-6]"),
    "small": re.compile(r"大小(?!于)|小大|[大小]号|[大小]数(?!据)"),
    "frequency": re.compile(rf"频次|出现频率|(?:出现|开出|出来|露面|露脸|出过|开过).{{0,12}}[次回]|"
                            rf"红.{{0,40}}(?:{_NUM})[次回]"),
    "avoid_previous": re.compile(r"(?:避开|排除|绕开|不要|别用).{0,5}(?:上|前)[一1]?期|"
                                 r"(?:上|前)[一1]?期.{0,20}(?:排|避|绕|剔|滤|去掉|不用|不要)"),
}
_PARITY = re.compile(r"奇偶|偶奇|单双|双单|[奇偶单双][数号]|[红蓝球颗个枚0-6一二两三四五六][奇偶]")
_PAIR = re.compile(rf"不同|互异|错开|重[叠复合样号了]|撞[车号]?|不一[样致]|共用|雷同|一样|相同|同一|{_NO_REPEAT}(?:了|吧|啊)?$")
_NEGATIVE = re.compile(r"排除|剔除|禁用|避开|绕开|去掉|拿掉|不想[看见要]|"
                       r"(?:(?<![分特])别|不要|不能|不许|禁止|不得)(?:再|给我)?(?:保留|留下|出现|选中|带上|放入|[放用选要带见有留含加])?"
                       r"|不[带含留选用]|(?:碰到|遇到|如果|若).{0,8}就换")
_POSITIVE = re.compile(r"保留|留[住着]|固定|锁定|必带|必须有|务必带|要带|带上|要有|得有|"
                       r"只[用留取选挑]|(?:改|换)成|(?<![不别])(?:选|定|带|留|用|要|加|放|塞)(?:上|个|颗|进|入)?(?=\d)"
                       r"|必须.{0,6}出现|(?<=\d)(?:号|这颗|这个)?(?:也|都|给我|一定|务必|必须|要|得)*(?:留|带|放进|选上|入选|出现|要)(?:上|下|着|住|在内)?$")
_PIN = re.compile(rf"{_POSITIVE.pattern}|{_NEGATIVE.pattern}|指定|必[须带有选]|务必")
_FREE = re.compile(r"随[便意]|无所谓|不[限管拘]|没[有啥]?(?:要求|意见)|都[行可]|不[作做]要求")
_COLOUR = re.compile(r"[红蓝]")
_POINTED_BALLS = re.compile(r"(?:这|那)(?:[一二两三四五六1-6])?[个颗枚](?:数字|号|球)|[这那](?:俩|些(?:数字|号码|球))")
# Keep undelimited adjacent ball numbers separate from ordinals, window
# sizes, quantities and limits. Never infer a number for the solver.
_DIGIT = re.compile(r"(?<!\d)(\d{1,2})(?!\d|[个颗枚次回期注张套组连区比:])")
_POOL = re.compile(r"(?:只(?:考虑|允许|可选|选|用)|(?:[里中]面?|之间)(?:任意|随便)?(?:[挑选取]|一个)|任选|[几二三四五六\d]选一)")
_RED_AMOUNT = re.compile(rf"(?:{_NUM})[颗枚个](?:红[球号]?)?$")
_ACTION_BEFORE = re.compile(rf"(?P<avoid>{_NEGATIVE.pattern})|保留|固定|锁定|留|带|只用|选用|要有|放入")


def _clues(text: str):
    if not text:
        return
    colours = set(_COLOUR.findall(text))
    if _FREE.search(text) and not _PIN.search(text) and not _DIGIT.search(text):
        return
    metrics = {name for name, pattern in _METRICS.items() if pattern.search(text)}
    if _PARITY.search(text):
        if colours == {"蓝"}:
            metrics.add("blue_odd")
        elif "蓝" not in colours:
            metrics.add("odd")
        else:
            yield Clue(("odd", "blue_odd"))
    for name in sorted(metrics):
        yield Clue((name,))
    if _PAIR.search(text) and not metrics:
        if colours == {"蓝"}:
            yield Clue(("distinct_blue",) if not _DIGIT.search(text) else ("distinct_blue", "keep_blue"))
        elif colours == {"红"}:
            yield Clue(("overlap",) if not _DIGIT.search(text) else ("overlap", "keep_red", "avoid_red"))
        elif not colours and re.search("互|彼此|两两", text):
            yield Clue(("distinct_blue", "overlap"))
    # Do not interpret "三个奇数", endpoints or distribution parameters
    # as ball identifiers. Width-padded identifiers remain strong evidence.
    if not colours and not _PIN.search(text):
        return
    kinds = ("keep_red", "avoid_red", "keep_blue", "avoid_blue")
    if len(colours) == 1:
        kinds = kinds[:2] if "红" in colours else kinds[2:]
    if not metrics and not re.search(r"但|除了|除外|不必|不用|无需|不是|不能不", text):
        # With mixed or nested actions, direction is not a clause-wide
        # property. Leave the unresolved parts visible for manual review.
        # A negated verb is a single direction, not evidence for both.
        avoid, keep = bool(_NEGATIVE.search(text)), bool(_POSITIVE.search(_NEGATIVE.sub(" ", text)))
        if avoid != keep:
            kinds = kinds[int(avoid)::2]
    if _POINTED_BALLS.search(text) and (_PIN.search(text) or _NEGATIVE.search(text) or _POSITIVE.search(text)):
        # A pronoun need not contain a literal ball. Its action still
        # needs a corresponding rule, even if we cannot resolve its value.
        yield Clue(kinds)
    actions = list(_ACTION_BEFORE.finditer(text))
    for match in _DIGIT.finditer(text):
        if (metrics or _BOUNDS.search(text)) and not match[0].startswith("0"):
            continue
        value = int(match[0])
        if not 1 <= value <= 33:
            continue
        local = kinds
        if not metrics and (len(colours) > 1 or len(actions) > 1):
            # A conjunction can change one role while preserving the other.
            # Use the last explicit colour and action preceding *this* ball.
            prefix = text[:match.start()]
            prior = _COLOUR.findall(prefix)
            verb = next((m for m in reversed(actions) if m.end() <= match.start()), None)
            if prior:
                local = tuple(k for k in local if k.endswith("red" if prior[-1] == "红" else "blue"))
            if verb:
                direction = "avoid" if verb["avoid"] else "keep"
                local = tuple(direction + "_" + k.split("_")[1] for k in local)
        yield Clue(tuple(dict.fromkeys(local)), value)


_TENTATIVE = re.compile(r"希望|可以的话|有条件|更好|更理想|不强求|能否|如果|要是|最好")
_GLOBAL = {"distinct_blue", "overlap", "avoid_previous"}


def contradictory(facts: SourceFacts, items: tuple[Item, ...], count: int) -> bool:
    """Check explicit opposites per ticket, without constructing a proposal.

    Incomplete language can still rule out a hard requirement, but two
    candidates in a blue pool are not two independently mandatory numbers.
    """
    hard = set()
    for rule in facts.rules:
        if not rule.fact.soft:
            hard.update(_coverage(rule.fact, rule.targets, count))
    for item in items:
        if item.soft is not False or not item.targets or len(item.clue.kinds) != 1:
            continue
        kind, = item.clue.kinds
        if kind in ("keep_red", "avoid_red", "avoid_blue") and item.clue.number is not None:
            values = (item.clue.number,)
        elif kind == "keep_blue" and item.values:
            values = item.values
        elif kind == "distinct_blue":
            values = ()
        else:
            continue
        hard.update(_coverage(Fact(kind, values, False), item.targets, count))
    fixed = set()
    for fact, target in hard:
        if fact.kind not in ("keep_red", "keep_blue"):
            continue
        avoid = fact.kind.replace("keep_", "avoid_")
        if all((Fact(avoid, (v,), False), target) in hard for v in fact.values):
            return True
        if fact.kind == "keep_blue" and len(fact.values) == 1 and (Fact("distinct_blue", (), False), target) in hard:
            if fact.values in fixed:
                return True
            fixed.add(fact.values)
    return False


def questions_to_check(question: str, facts: SourceFacts, count: int) -> tuple[Item, ...]:
    """Decompose unverified text once, before seeing a proposed answer."""
    if facts.complete:
        return ()
    items = []
    assigned = scope(question, count).targets
    parts = clauses(question)
    context = Context(parts, facts, count)
    for key, part in parts.items():
        index = int(key)
        original = part.strip().strip(_EDGE).strip()
        if not original or index in facts.withdrawn or (original in facts.certified and index not in facts.pending):
            continue
        fragments = facts.pending.get(index)
        # Predicates can straddle a conjunction (one verb for both colours).
        if fragments and len(fragments) > 1 and _METRICS["avoid_previous"].search(original):
            items.append(Item(index, Clue(("avoid_previous",)), (0,), bool(_SOFT.search(original))))
        if fragments is None:
            fragment = scope(part, count)
            rest = _TOTAL.sub("", fragment.rest.strip(_EDGE))
            fragments = [(_UNIT.sub(" ", rest).strip(_EDGE + " "), tuple(sorted(fragment.targets)) or (0,))]
        for text, targets in fragments:
            links = facts.dependencies.get(index, ())
            soft = bool(links or _SOFT.search(text) or _CONDITIONAL.search(text) or re.search("更好|更理想", text))
            if targets == (0,) and (name := context.named_target(index)):
                links += (name[0],)
                targets = (name[1],)
            if (soft and _MUST.search(text)) or (not soft and _TENTATIVE.search(text)):
                soft = None
            if ref := context.reference(index, text):
                if ref.kind == "keep_blue":
                    items.append(Item(index, Clue((ref.kind,)), targets, soft, tuple(sorted(ref.values)), ref.source, links))
                else:
                    for value in ref.values:
                        items.append(Item(index, Clue((ref.kind,), value), targets, soft, (), ref.source, links))
                continue
            if context.distinct(index, text):
                items.append(Item(index, Clue(("distinct_blue",)), (0,), soft, (), index - 1, links))
                if not _DIGIT.search(text):
                    continue
            if (_DIGIT.search(text) and not _BOUNDS.search(text) and not any(p.search(text) for p in _METRICS.values())
                    and (colour := context.inherited_colour(index, text))):
                text = colour + text
                if not context.named_target(index):
                    links += (index - 1,)
            clues = list(_clues(text))
            # A choice among blue numbers is one set. Neither separate
            # singletons nor numbers borrowed from other clauses can fill it.
            if (clues and all(c.number and "keep_blue" in c.kinds for c in clues)
                    and set(_COLOUR.findall(text)) == {"蓝"} and not _NEGATIVE.search(text)):
                values = tuple(sorted({c.number for c in clues}))
                assignment = context.assignment(index, values)
                if assignment or _POOL.search(text):
                    items.append(Item(index, Clue(("keep_blue",)), targets, soft, values, linked=links))
                    if assignment == index:
                        items.append(Item(index, Clue(("distinct_blue",)), (0,), soft, linked=links))
                    continue
            for clue in clues:
                group = targets
                if set(clue.kinds) <= _GLOBAL:
                    group = (0,)
                elif (assigned and targets == (0,) and not shared_scope(_text(original), count)
                      and context.neighbour(index, -1)):
                    # An unbound fragment can name an alias, refer to a group
                    # or introduce a shared property. Do not guess which one.
                    group = ()
                values = parameters(text, clue.kinds[0]) if len(clue.kinds) == 1 else ()
                antecedent = None
                required = links
                if clue.kinds == ("zones",) and not values:
                    values, distribution = context.distribution(index, targets)
                    required += distribution
                if clue.kinds == ("frequency",) and not values:
                    tail = context.frequency_tail(index, targets)
                    if tail and (values := parameters(text + tail, "frequency")):
                        required += (index + 1,)
                if (clue.kinds == ("frequency",) and not values and index > 1
                        and parts[str(index - 1)].rstrip().endswith(("，", ","))):
                    # A ball count and its appearance threshold can occur
                    # in adjacent fragments. Never cross a change of owner.
                    prior = facts.pending.get(index - 1, [])
                    if len(prior) == 1:
                        before, owner = prior[0]
                        if (targets == owner and "红" in before and _RED_AMOUNT.search(before)
                                and not list(_clues(before)) and "蓝" not in text):
                            values = parameters(before + text, "frequency")
                            if values:
                                antecedent = index - 1
                                if _SOFT.search(before):
                                    soft = True
                items.append(Item(index, clue, group, soft, values, antecedent, required))
    return tuple(dict.fromkeys(items))


@dataclass(frozen=True, slots=True, repr=False)
class Comparison:
    """Only locally derived hints may leave this request.

    The per-item interpretations are for detecting drift only. They are
    neither instructions for the next call nor a source of verified facts.
    """

    missing: tuple[int, ...]
    matched: tuple[int, ...]
    retry: tuple[int, ...]
    unsupported: frozenset[int]
    recheck: tuple[Item, ...]
    interpretations: dict[Item, frozenset[tuple[Fact, int]]]
    bound: set[int]

    @property
    def extra(self) -> bool:
        return bool(self.unsupported)

    def changed(self, previous: "Comparison") -> set[int]:
        return {item.source for item, meaning in previous.interpretations.items()
                if self.interpretations.get(item) != meaning}


def compare(question: str, facts: SourceFacts, items: tuple[Item, ...], spec: SolveSpec,
            evidence: list[str], citations: list[frozenset[int]] | None = None) -> Comparison:
    """Check both directions, with no trust in assignments from the first answer.

    A direct citation is stronger than a quoted span. On receipt validation
    the original IDs are unavailable, so derive anchors from verbatim text.
    """
    count = spec.count
    anchors = {int(k): v.strip().strip(_EDGE).strip() for k, v in clauses(question).items()}
    expected = {}
    positioned = set()
    for rule in facts.rules:
        for key in _coverage(rule.fact, rule.targets, count):
            expected.setdefault(key, []).append(frozenset(facts.required_sources(rule)))
            if rule.targets != (0,):
                positioned.add(key)
    observed = set()
    present = set()
    supported = [set() for _ in items]
    unsupported = set()
    bound = set()
    for i, (rule, quote) in enumerate(zip(spec.rules, evidence)):
        refs = citations[i] if citations is not None else {
            n for n, text in anchors.items() if text and (text in quote or quote in text)}
        fact = Fact(rule.kind, tuple(rule.values), rule.soft)
        anchored = True
        for key in _coverage(fact, (rule.target,), count):
            atom, target = key
            present.add((atom.kind, atom.values))
            found = any(required <= refs for required in expected.get(key, ()))
            specific = found and key in positioned
            if found:
                observed.add(key)
            for j, item in enumerate(items):
                if (item.source in refs and (not item.antecedent or item.antecedent in refs)
                        and all(n in refs for n in item.linked) and item.matches(atom, target)):
                    supported[j].add(key)
                    found = True
                    specific |= item.targets not in ((), (0,))
            anchored &= specific
            # An unordered distribution can span separate clauses for the
            # heading, values and free order. It has its own domain check.
            if not found and atom.kind in ("distinct_blue", "keep_blue"):
                found = bool("蓝" in quote and _FREE_ORDER.search(quote)
                             and len(_ONE_EACH.findall(_text(quote))) == count)
            if not found:
                unsupported.add(i)
        if anchored:
            bound.add(i)
    matched, retry, missing = [], [], set()
    for i, rule in enumerate(facts.rules, 1):
        if observed.issuperset(_coverage(rule.fact, rule.targets, count)):
            matched.append(i)
        else:
            retry.append(i)
            # Wrong recipients, citations or strength get their specific
            # diagnostic. Only an absent requirement is a missing excerpt.
            if any((atom.kind, atom.values) not in present
                   for atom, _ in _coverage(rule.fact, rule.targets, count)):
                missing.add(rule.sources[-1])
    recheck = []
    interpretations = {}
    for item, meaning in zip(items, supported):
        targets = {target for _, target in meaning}
        required = range(1, count + 1) if item.targets == (0,) else item.targets
        if not targets or not targets.issuperset(required):
            missing.add(item.source)
            recheck.append(item)
        else:
            interpretations[item] = frozenset(meaning)
    return Comparison(tuple(sorted(missing)), tuple(matched), tuple(retry), frozenset(unsupported),
                      tuple(recheck), interpretations, bound)
