"""A one-use editing scope for a typed, partially verified interpretation.

All task numbers belong to the local reading. Only the open operations and
indices into the original planning data go back to the model. In particular,
the rejected proposal, conversation identifiers and ledger never go on wire.
"""
from dataclasses import dataclass
from secrets import token_hex
from typing import TYPE_CHECKING, Annotated, Literal

from pydantic import Field, ValidationError

from .models import Model
from .plan_coverage import Comparison, Item
from .plan_facts import Fact, Requirement, _coverage
from .plan_workflow import Planning, Reading, Step, prerequisites
from .solve_models import RuleKind, SolveRule

if TYPE_CHECKING:
    from .intent_plan import PlanCheck


class Directive(Model):
    """One requirement owns both its addressees and its evidence."""

    targets: list[Annotated[int, Field(ge=0, le=5)]] = Field(min_length=1, max_length=5)
    kind: RuleKind
    values: list[int] = Field(max_length=33)
    soft: bool
    sources: list[int] = Field(min_length=1, max_length=40)


class Edit(Model):
    id: int = Field(ge=1, le=40)
    op: Literal["add", "replace", "remove"]
    use: int | None = Field(default=None, ge=1, le=40)
    rule: Directive | None = None


class Patch(Model):
    status: Literal["patch"]
    revision: str = Field(min_length=16, max_length=16)
    edits: list[Edit] = Field(min_length=1, max_length=40)


@dataclass(frozen=True, slots=True, repr=False)
class Task:
    id: int
    state: Literal["keep", "add", "replace", "remove"]
    # Each source owns its targets, evidence, hardness and applicable kinds.
    source: Requirement | Item
    check_index: int | None = None

    @property
    def anchor(self) -> int:
        return self.source.source if isinstance(self.source, Item) else self.source.sources[-1]

    @property
    def dependencies(self) -> tuple[Step, ...]:
        if self.state == "remove":
            return ()
        kinds = self.source.clue.kinds if isinstance(self.source, Item) else (self.source.fact.kind,)
        return prerequisites(kinds)

    def hint(self) -> dict:
        result = dict(id=self.id, op=self.state)
        if self.state != "remove":
            if self.check_index:
                result["check"] = self.check_index
            else:
                result["known"] = self.id
        return result

    def apply(self, edit: Edit, count: int) -> dict | None:
        if edit.op != self.state:
            raise ValueError
        fields = edit.model_fields_set - {"id", "op"}
        if self.state == "remove":
            if fields:
                raise ValueError
            return None
        if fields == {"use"} and isinstance(self.source, Requirement) and edit.use == self.id:
            return self.source.directive()
        if fields != {"rule"} or not edit.rule:
            raise ValueError
        rule = edit.rule
        for target in rule.targets:
            SolveRule(kind=rule.kind, values=rule.values, target=target, soft=rule.soft)
        if prerequisites((rule.kind,)) != self.dependencies:
            raise ValueError
        fact = Fact(rule.kind, tuple(rule.values), rule.soft)
        # Evidence is part of the edit permission, not just text for the UI.
        source = self.source
        if isinstance(source, Requirement):
            if (fact != source.fact or sorted(rule.targets) != sorted(source.targets)
                    or sorted(rule.sources) != sorted(source.sources)):
                raise ValueError
        else:
            refs = {source.source, *source.linked}
            if source.antecedent:
                refs.add(source.antecedent)
            if sorted(rule.sources) != sorted(refs):
                raise ValueError
            if source.targets and sorted(rule.targets) != sorted(source.targets):
                raise ValueError
            if rule.kind == "keep_blue" and source.clue.number and rule.values != [source.clue.number]:
                raise ValueError
            # Check *every* atom. One valid number cannot authorize a second
            # number or an additional ticket under the same task number.
            if not all(source.matches(atom, t) for atom, t in _coverage(fact, tuple(rule.targets), count)):
                raise ValueError
        return rule.model_dump()


def task_list(reading: Reading, count: int, delta: Comparison,
              draft: tuple[Requirement, ...]) -> tuple[Task, ...]:
    """Stable source order across attempts, even for equivalent split/grouped rules."""
    rejected = [draft[i] for i in delta.unsupported]

    def state(kept, anchor):
        if kept:
            return "keep"
        if any(anchor in row.sources for row in rejected):
            return "replace"
        return "add"

    tasks = []
    for i, rule in enumerate(reading.facts(count).rules, 1):
        tasks.append(Task(i, state(i in delta.matched, rule.sources[-1]), rule))
    for i, item in enumerate(reading.items(count), 1):
        tasks.append(Task(len(tasks) + 1, state(item in delta.interpretations, item.source), item, i))
    return tuple(tasks)


@dataclass(frozen=True, slots=True, repr=False)
class EditScope:
    revision: str
    count: int
    periods: int | None
    tasks: tuple[Task, ...]
    retained: tuple[tuple[int, Requirement], ...]

    def payload(self) -> dict:
        return dict(revision=self.revision, tasks=[t.hint() for t in self.tasks if t.state != "keep"])

    def merge(self, raw: object, check: "PlanCheck") -> dict | None:
        """Return a candidate for ordinary compilation, never a preview."""
        check.stage = "PLAN_SCHEMA"
        try:
            patch = Patch.model_validate(raw)
        except ValidationError as error:
            detail = error.errors(include_input=False, include_url=False, include_context=False)[0]
            check.difference = next((k for k in reversed(detail["loc"]) if k in Directive.model_fields), "shape")
            check.missing = ()
            return None
        check.stage = "PLAN_EVIDENCE"
        pending = {t.id: t for t in self.tasks if t.state != "keep"}
        check.missing = tuple(sorted({t.anchor for t in pending.values()}))
        if patch.revision != self.revision:
            return None
        changes = {}
        for edit in patch.edits:
            task = pending.pop(edit.id, None)
            if task is None:
                if edit.id <= len(self.tasks):
                    check.missing = (self.tasks[edit.id - 1].anchor,)
                return None
            try:
                changes[edit.id] = task.apply(edit, self.count)
            except ValueError:
                check.missing = (task.anchor,)
                return None
        if pending:
            check.missing = tuple(sorted({t.anchor for t in pending.values()}))
            return None
        # Local order, never the order in which the model happened to edit.
        rows = [(i, r.directive()) for i, r in self.retained]
        rows.extend((i, r) for i, r in changes.items() if r is not None)
        rules, groups = [], {}
        for i, rule in sorted(rows, key=lambda pair: pair[0]):
            source = self.tasks[i - 1].source
            # Multiple individual checks on a single pronoun can express
            # one preference. Splitting it would change the solver's priority.
            if (isinstance(source, Item) and source.antecedent and source.clue.number is not None
                    and rule["kind"] in ("keep_red", "avoid_red", "avoid_blue")):
                key = (source.source, source.antecedent, rule["kind"], rule["soft"],
                       tuple(sorted(rule["targets"])), tuple(sorted(rule["sources"])))
                if key in groups:
                    groups[key]["values"].extend(rule["values"])
                    continue
                groups[key] = rule
            rules.append(rule)
        return dict(status="ready", count=self.count, periods=self.periods, rules=rules)


def edit_scope(check: "PlanCheck", planning: Planning | None) -> EditScope | None:
    """Require a trustworthy anchor and an unambiguous task for every change."""
    delta, reading = check.comparison, check.reading
    if (not planning or not planning.count or not reading or not delta or not check.draft
            or check.requests != 1 or not check.correctable or check.need):
        return None
    count = planning.count
    facts, items = reading.facts(count), reading.items(count)
    if (planning.known != tuple(r.directive() for r in facts.rules)
            or planning.checks != tuple(item.hint() for item in items)):
        return None
    tasks = list(check.tasks)
    # Only clauses recorded by the independent comparison may be replaced.
    # No condition may be withdrawn on the strength of a model's claim.
    rejected = {i: check.draft[i] for i in delta.unsupported}

    if not any(t.state == "keep" for t in tasks):
        return None
    replaced = {t.anchor for t in tasks if t.state == "replace"}
    for _, row in sorted(rejected.items()):
        if replaced.isdisjoint(row.sources):
            # A complete independent reading proves an unsupported addition.
            # With unexplained text it could instead be an unrecognised need.
            if not facts.complete:
                return None
            tasks.append(Task(len(tasks) + 1, "remove", row))
    if len(tasks) > 40 or all(t.state == "keep" for t in tasks):
        return None

    # Rebuild literal requirements from original text. A nonliteral reading
    # can only be retained locally if *all* its atoms passed comparison. Its
    # exact meaning will be checked again by Comparison.changed after merge.
    retained = [(i, facts.rules[i - 1]) for i in delta.matched]
    protected = set().union(*delta.interpretations.values())
    if protected:
        covered = set()
        for i, row in enumerate(check.draft):
            atoms = set(_coverage(row.fact, row.targets, count))
            if i not in rejected and atoms <= protected:
                owner = next((t for t in tasks if isinstance(t.source, Item) and t.state == "keep"
                              and t.anchor in row.sources and atoms & delta.interpretations[t.source]), None)
                if owner is None:
                    continue
                retained.append((owner.id, row))
                covered.update(atoms)
        if covered != protected:
            return None
    return EditScope(token_hex(8), count, planning.periods, tuple(tasks), tuple(retained))
