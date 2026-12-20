"""Check the user's side of a plan, including clauses we cannot translate.

A clue can disprove coverage. It cannot create a rule, supply a guessed
number, or make an unverified interpretation appear verified in the UI.
"""

import re
from dataclasses import dataclass

from .plan_facts import SourceFacts
from .plan_sources import _BOUNDS, _EDGE, _MEASURES, _TOTAL, _UNIT, clauses, scope
from .solve_models import SolveRule, SolveSpec


@dataclass(frozen=True, slots=True)
class Clue:
    kinds: tuple[str, ...]
    number: int | None = None

    def covered(self, rules: list[SolveRule]) -> bool:
        return any(rule.kind in self.kinds and (self.number is None or self.number in rule.values)
                   for rule in rules)


# These indicate a dimension, not its value. A single clause can refer
# to several dimensions, including ones that the literal parser missed.
_METRICS = {
    **_MEASURES,
    "zones": re.compile(r"[三3]区|区间比|各区|每个?区"),
    "run": re.compile(r"连号|[二两三四五六2-6]连(?!续)|相邻|挨着|连续[的数号]"),
    "small": re.compile(r"大小(?!于)|小大|[大小]号|[大小]数(?!据)"),
    "frequency": re.compile(r"频次|出现频率|(?:出现|开出|出来|露面|露脸|出过|开过).{0,12}[次回]"),
    "avoid_previous": re.compile(r"(?:避开|排除|绕开|不要|别用).{0,5}(?:上|前)[一1]?期"),
}
_PARITY = re.compile(r"奇偶|偶奇|单双|双单|[奇偶单双][数号]|[红蓝球颗个枚0-6一二两三四五六][奇偶]")
_PAIR = re.compile(r"不同|互异|重[叠复合样]|撞[车号]?|不一[样致]|共用|雷同|一样|相同")
_PIN = re.compile(r"保留|排除|留住|固定|锁定|指定|必[须带有选]|务必|禁用|别[放用选要带]|不想[看见要]|不要")
_NEGATIVE = re.compile(r"排除|剔除|禁用|避开|别[放用选要带见]|不想[看见要]|不要|不能[放用选带有见]|不许")
_POSITIVE = re.compile(r"保留|留住|固定|锁定|必带|必须有|务必带")
_FREE = re.compile(r"随[便意]|无所谓|不[限管拘]|没[有啥]?(?:要求|意见)|都[行可]|不[作做]要求")
_COLOUR = re.compile(r"[红蓝]")
_POINTED_BALLS = re.compile(r"(?:这|那)(?:[一二两三四五六1-6])?[个颗枚](?:数字|号|球)|(?:这|那)些(?:数字|号码|球)")
# Keep undelimited adjacent ball numbers separate from ordinals, window
# sizes, quantities and limits. Never infer a number for the solver.
_DIGIT = re.compile(r"(?<!\d)(\d{1,2})(?!\d|[个颗枚次回期注张套组连区比:])")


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
    for name in metrics:
        yield Clue((name,))
    if _PAIR.search(text) and colours and not metrics:
        if colours == {"蓝"}:
            yield Clue(("distinct_blue", "keep_blue"))
        elif colours == {"红"}:
            yield Clue(("overlap", "keep_red", "avoid_red"))
    # Do not interpret "三个奇数", endpoints or distribution parameters
    # as ball identifiers. Width-padded identifiers remain strong evidence.
    if not colours and not _PIN.search(text):
        return
    kinds = ("keep_red", "avoid_red", "keep_blue", "avoid_blue")
    if len(colours) == 1:
        kinds = kinds[:2] if "红" in colours else kinds[2:]
    if not metrics and len(colours) == 1 and not re.search(r"但|除了|除外|不必|不用|无需|不是|不能不", text):
        # With mixed or nested actions, direction is not a clause-wide
        # property. Leave the unresolved parts visible for manual review.
        avoid, keep = bool(_NEGATIVE.search(text)), bool(_POSITIVE.search(text))
        if avoid != keep:
            kinds = (kinds[int(avoid)],)
    if _POINTED_BALLS.search(text) and (_PIN.search(text) or _NEGATIVE.search(text) or _POSITIVE.search(text)):
        # A pronoun need not contain a literal ball. Its action still
        # needs a corresponding rule, even if we cannot resolve its value.
        yield Clue(kinds)
    for match in _DIGIT.finditer(text):
        if (metrics or _BOUNDS.search(text)) and not match[0].startswith("0"):
            continue
        value = int(match[0])
        if not 1 <= value <= 33:
            continue
        yield Clue(kinds, value)


def coverage_gaps(question: str, facts: SourceFacts, spec: SolveSpec, evidence: list[str],
                  citations: list[frozenset[int]] | None = None) -> tuple[int, ...]:
    """Find unsupported fragments without trusting the model's own checklist.

    Direct references take precedence: quoting the span from 1 to 4 for a
    pronoun must not implicitly claim clauses 2 and 3. At the independent
    receipt boundary only the verbatim evidence is available.
    """
    if facts.complete:
        return ()
    missing = []
    for key, part in clauses(question).items():
        original = part.strip().strip(_EDGE).strip()
        if not original or original in facts.certified or int(key) in facts.withdrawn:
            continue
        # A batch total ("加起来共几注") does not name a red-ball sum.
        rest = _TOTAL.sub("", scope(part, spec.count).rest.strip(_EDGE))
        text = _UNIT.sub(" ", rest).strip(_EDGE + " ")
        clues = list(_clues(text))
        if not clues:
            continue
        number = int(key)
        if citations is None:
            rows = [r for r, quote in zip(spec.rules, evidence)
                    if original in quote or quote in original]
        else:
            rows = [r for r, ids in zip(spec.rules, citations) if number in ids]
        if not all(c.covered(rows) for c in clues):
            missing.append(number)
    return tuple(missing)
