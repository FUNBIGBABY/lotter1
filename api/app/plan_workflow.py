"""Read-only task planning. A recipe grants no permission to read data or run tools."""

import re
from dataclasses import dataclass, field
from typing import Literal

from pydantic import Field

from .models import Model
from .plan_coverage import Item, contradictory, questions_to_check
from .plan_facts import SourceFacts, source_facts
from .plan_sources import (_EDGE, _UNIT, _number, _text, clauses, excerpt, explicit_count, scope, undecided,
                           unsupported_relation)
from .solve_models import SolveRule, SolveSpec
from .ticket_solver import SolveError, check_static_constraints

Step = Literal["sample", "previous", "frequency", "solve", "verify"]
Need = Literal["subject", "count", "periods", "ball", "conflict", "relation", "task", "conditions", "unsupported"]


PLANNING_PROMPT = (
    "本题先拆解再交付。planning是本机仅从原话得到的线索。核对总注数、期数，分清共同要求、"
    "分别适用的条件和整组限制。每段原话都要检查，包括remaining。省略的主语和指代可向前找唯一依据。"
    "逐项保留软硬程度和范围。先后分批选号时区分每批数量和总注数。"
    "指定期数由本机取样，开出次数下限用frequency，排上期用avoid_previous，"
    "这两项可以和分注条件并用。由本机求解及逐注核验，不需要你访问开奖或给号码。"
    "JSON可多两项：use是复用planning.known中完整条件的编号数组，从1开始，不是分句号。"
    "逐条确认适用后引用，引用过的不要重复写。只把剩下的条件写在rules，全部引用则rules为空数组。"
    '如不使用引用也可给完整rules。不要复制planning的字段。输出示例仅示意结构：'
    '{"status":"ready","count":2,"periods":null,"use":[1],"rules":[]}。'
    "仅确需澄清或不支持时再填need，按缺什么来选，取值只限"
    "subject注序、count注数、periods期数、ball球色或号码、conflict冲突、relation跨注关系、"
    "task其他任务、conditions缺少明确条件、unsupported无法表达。此时use和rules均空且期数注数为null。"
)


class PlanWorkflow(Model):
    steps: list[Step]
    need: Need | None


class ReviewedFact(Model):
    rule: SolveRule
    quote: str = Field(min_length=1, max_length=160, repr=False)


class PlanReview(Model):
    facts: list[ReviewedFact] = Field(max_length=40)
    complete: bool


@dataclass(slots=True, repr=False)
class Reading:
    """One source of literal requirements for this request, never a model's proposal."""

    question: str
    _facts: dict[int, SourceFacts] = field(default_factory=dict, init=False)
    _items: dict[int, tuple[Item, ...]] = field(default_factory=dict, init=False)

    def items(self, count: int) -> tuple[Item, ...]:
        facts = self.facts(count)
        if count not in self._items:
            self._items[count] = questions_to_check(self.question, facts, count)
        return self._items[count]

    def facts(self, count: int) -> SourceFacts:
        # A correction may change the number of tickets. Resolve relative
        # positions again in that case. Never cache across questions.
        if type(count) is not int or not 1 <= count <= 5:
            raise ValueError("invalid ticket count")
        if count not in self._facts:
            self._facts[count] = source_facts(self.question, count)
        return self._facts[count]

    def excerpts(self, indices: tuple[int, ...]) -> list[str]:
        """Return only verbatim local text. Never display a supplier's explanation."""
        parts = clauses(self.question)
        quotes = []
        for index in indices:
            try:
                quote = excerpt(parts, [index])
            except ValueError:
                continue
            if quote not in quotes:
                quotes.append(quote)
            if len(quotes) == 3:
                break
        return quotes

    def review(self, count: int) -> PlanReview:
        source = self.facts(count)
        parts = clauses(self.question)
        facts = []
        complete = source.complete
        for requirement in source.rules:
            # Match the anchor used by mismatch(). The proposal may include
            # a longer quotation to show the subject and its antecedent.
            try:
                quote = excerpt(parts, list(source.required_sources(requirement)))
            except ValueError:
                complete = False
                continue
            fact = requirement.fact
            for target in requirement.targets:
                if len(facts) == 40:
                    return PlanReview(facts=facts, complete=False)
                try:
                    rule = SolveRule(kind=fact.kind, target=target, values=list(fact.values), soft=fact.soft)
                except ValueError:
                    complete = False
                    continue
                facts.append(ReviewedFact(rule=rule, quote=quote))
        return PlanReview(facts=facts, complete=complete and bool(facts))


def prerequisites(kinds: tuple[str, ...]) -> tuple[Step, ...]:
    """A condition never grants permission to execute its dependencies."""
    if kinds == ("frequency",):
        return ("sample", "frequency")
    if kinds == ("avoid_previous",):
        return ("previous",)
    return ()


def execution_steps(spec: SolveSpec, periods: int | None) -> list[Step]:
    """Only dependencies implied by the reviewed rules, in execution order."""
    required = {step for rule in spec.rules for step in prerequisites((rule.kind,))}
    if periods is not None:
        required.add("sample")
    order: tuple[Step, ...] = ("sample", "previous", "frequency")
    steps = [step for step in order if step in required]
    steps.extend(("solve", "verify"))
    return steps


@dataclass(frozen=True, slots=True, repr=False)
class Planning:
    """One bounded set of references, local to the current message."""

    count: int | None
    periods: int | None
    known: tuple[dict, ...]
    remaining: tuple[int, ...]
    checks: tuple[dict, ...] = ()

    def payload(self) -> dict:
        fields = {"count": self.count, "periods": self.periods, "known": self.known, "remaining": self.remaining}
        if self.checks:
            fields["checks"] = self.checks
        return fields


def _periods(rest: str) -> set[int]:
    periods = set()
    for match in _UNIT.finditer(rest):
        if match[2] != "期":
            continue
        n = _number(match[1])
        if n != 1 or not rest[:match.start()].rstrip().endswith(("上", "前")):
            periods.add(n)
    return periods


_DEFER = r"(?:没[有想]?定|还没说|没想好|待定|稍后|晚点|回头|等我补|接下来发)"
_FIELD = r"(?:号码|球号|颜色|球色|哪个[红蓝]球|红[球色号]?(?:还是|或)蓝[球色号]?|蓝[球色号]?(?:还是|或)红[球色号]?|次数|期数|注数)"
_MISSING = re.compile(
    rf"(?P<item>{_FIELD}).{{0,5}}{_DEFER}|{_DEFER}.{{0,5}}(?P<after>{_FIELD})"
)
_PENDING_CHOICE = re.compile(rf"^(?:到底|具体)?(?:要|选|用|挑|取)?哪[一1]?[个颗枚](?:我|还|都|暂时)*{_DEFER}")


def _missing(question: str) -> Need | None:
    # Identify the unresolved quantity in its own clause. A pending
    # statistic is not necessarily an unresolved ticket position.
    previous = ""
    for part in clauses(question).values():
        text = _text(part)
        if match := _MISSING.search(text):
            field = match["item"] or match["after"]
        elif previous and re.fullmatch(rf"(?:还|我|都|暂时)*{_DEFER}", text.strip(_EDGE)) and (
                noun := re.search(rf"{_FIELD}$", previous)):
            field = noun[0]
        elif previous and _PENDING_CHOICE.match(text) and re.search(r"[红蓝][球号色]|球号|号码", previous):
            field = "球号"
        else:
            # Resolve a deferred field only across a comma. A new sentence,
            # unrelated clause or explicit ticket unit ends the reference.
            previous = text.rstrip(",") if text.endswith(",") else ""
            continue
        if field == "期数":
            return "periods"
        if field == "注数":
            return "count"
        return "conditions" if field == "次数" else "ball"
    return "subject" if undecided(question) else None


def impossible_window(spec: SolveSpec, periods: int | None) -> bool:
    """One number can appear at most once per verified draw."""
    return periods is not None and any(
        r.kind == "frequency" and not r.soft and r.values[1] > periods for r in spec.rules
    )


def prepare(question: str, reading: Reading | None = None) -> tuple[Planning | None, Need | None]:
    """Keep requirements scoped to the user's text, independent of the model."""
    if reading and reading.question != question:
        raise ValueError("reading belongs to another request")
    if need := _missing(question):
        return None, need
    if unsupported_relation(question):
        return None, "relation"
    try:
        count = explicit_count(question)
    except ValueError:
        return None, "count"
    if count is not None and not 1 <= count <= 5:
        return None, "count"
    try:
        # A missing total cannot be used to assign relative positions.
        rest = scope(question, count or 5).rest
    except ValueError:
        return None, "count" if count else "subject"
    try:
        windows = _periods(rest)
        if len(windows) > 1 or any(not 1 <= n <= 100 for n in windows):
            return None, "periods"
    except ValueError:
        # Even a quantity the bounded number reader cannot represent
        # belongs to its unit. A malformed window never changes ticket count.
        return None, "periods"
    periods = next(iter(windows), None)
    parts = clauses(question)
    if len(parts) > 40:
        return None, None
    known: tuple[dict, ...] = ()
    checks = ()
    covered: set[int] = set()
    try:
        if count:
            facts = reading.facts(count) if reading else source_facts(question, count)
            if facts.ambiguous_ball:
                return None, "ball"
            if reading:
                items = reading.items(count)
                if items and contradictory(facts, items, count):
                    return None, "conflict"
                checks = tuple(item.hint() for item in items[:40])
            if spec := facts.spec(count):
                check_static_constraints(spec)
                if impossible_window(spec, periods):
                    return None, "periods"
                known = tuple(r.directive() for r in facts.rules)
                # A subject or antecedent may be cited by another rule, yet
                # still contain an unresolved requirement of its own.
                covered = {int(k) for k, v in parts.items() if v.strip().strip(_EDGE).strip() in facts.certified}
                covered.difference_update(facts.pending)
                covered.update(facts.withdrawn)
    except SolveError:
        return None, "conflict"
    except ValueError:
        # Leave uncertain fragments to the ordinary validator.
        pass
    remaining = tuple(int(k) for k in parts if int(k) not in covered)
    need = None
    if not re.search("[红蓝]", rest) and re.search(
            r"(?:避开|排除|保留|锁定|不选|不要|不带)(?:0?[1-9]|1[0-6])(?:号)?(?:[,、;。!?\n]|$)", rest):
        need = "ball"
    return Planning(count, periods, known, remaining, checks), need


def workflow(spec: SolveSpec | None, periods: int | None, status: str,
             need: Need | None, reason: str | None) -> PlanWorkflow:
    if spec is not None:
        return PlanWorkflow(steps=execution_steps(spec, periods), need=None)
    if not need:
        if reason == "conflict":
            need = "conflict"
        elif reason == "target":
            need = "subject"
        elif reason == "ball":
            need = "ball"
        else:
            need = "unsupported" if status == "unsupported" else "conditions"
    return PlanWorkflow(steps=[], need=need)
