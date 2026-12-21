"""Compare a plan with independently readable requirements in the original question.

Only complete fragments can certify a rule. Unknown language is left for
manual review; it must not erase a known obligation in another clause.
"""

import re
from dataclasses import dataclass, field

from .plan_sources import (_EDGE, _LIST, _MEASURES, _NUM, _REMAINING, _TICKET, _TOTAL, _UNIT, _number,
                           _text, clauses, ordered_blues, scope, staged_targets)
from .solve_models import SolveRule, SolveSpec
from .ticket_facts import red_partitions


@dataclass(frozen=True, slots=True)
class Fact:
    kind: str
    values: tuple[int, ...]
    soft: bool


@dataclass(frozen=True, slots=True)
class Requirement:
    fact: Fact
    targets: tuple[int, ...]
    sources: tuple[int, ...]

    def directive(self) -> dict:
        return dict(kind=self.fact.kind, values=list(self.fact.values), soft=self.fact.soft,
                    targets=list(self.targets), sources=list(self.sources))


# A conjunction may be grouped or split. A blue choice is a single pool.
def _atoms(fact: Fact) -> tuple[Fact, ...]:
    kind, values, soft = fact.kind, fact.values, fact.soft
    if kind in ("keep_red", "avoid_red", "avoid_blue"):
        return tuple(Fact(kind, (v,), soft) for v in values)
    if kind == "keep_blue":
        return (Fact(kind, tuple(sorted(values)), soft),)
    if kind in ("span", "sum"):
        lo, hi = (5, 32) if kind == "span" else (21, 183)
        return (Fact(kind, (max(lo, values[0]), min(hi, values[1])), soft),)
    return (fact,)


_LEAD = re.compile(r"^(?:请|麻烦|帮忙|帮我|给我|想要|生成|挑|选|给|配|来|做|出|要(?!是)|一共|总共|按|看|参考|最近|近|过去|开奖|:)+")
_ALL_SLOTS = re.compile(rf"(?:每[一1]?|所有的?|全部的?|各){_TICKET}|共同|全部都")
_SCOPE = re.compile(rf"({_NUM}){_TICKET}(?:的?[红蓝][球号色]?)?(?:都|均|各|一律)")
_SOFT = re.compile(r"尽量|尽可能|最好|优先|偏好|倾向于?|能的话")
_CONDITIONAL = re.compile(r"(?:如果|要是|假如)(?:可以|能)?(?:做到|让)?(.+?)(?:就|会)?(?:更好|更理想|最好)")
_MUST = re.compile(r"必须|务必|一定|绝对|强制")
_KEEP = r"保留|留下?|锁(?:定|住)?|固定用?|统一|保住|必选|必带|得带|要有|有个?|含有?|带上?|选[用择]?|只用|用|定为|是|要"
_AVOID = (r"排除|剔除|去掉|避开|不要|不用|不选|不留|不带|不含|不许(?:选|用|带)?|不能(?:有|选|带|用|出现)?"
          r"|(?:可)?别(?:要|选|带|留|用|挑|出现)?|不能要|禁止(?:选|用)?")
_ACTION = rf"(?:{_AVOID}|{_KEEP})"
_BALL = re.compile(
    rf"(?P<before>{_ACTION})?(?P<colour>红|蓝)(?:球|色|号|的)?(?:号码)?(?:里)?"
    rf"(?P<middle>{_ACTION})?(?:为|是|在|:)?"
    rf"(?P<list>(?:{_NUM})(?:(?:、|,|和|及|与|或|或者)(?:{_NUM})){{0,32}})"
    rf"(?:号|号球)?(?:都)?(?P<after>{_ACTION})?(?P<choice>任选(?:其一|一个)?|二选一|里挑)?"
)
_BLUE = r"蓝(?:球|色|号|的)?"
_ALTERNATIVES = re.compile(
    rf"(?:{_BLUE}(?P<choice>不是|要么)|不是{_BLUE})(\d{{1,2}})号?,?(?P<join>就是|要么)(?:{_BLUE})?(\d{{1,2}})号?"
)
_FINAL_ACTION = re.compile(r"(?<=\d)号?(?:就|也)?(不|别|得|要)(?:放|选|用|带)(?:进去|进来|上)?$")
_SPLIT = re.compile(rf"(?:并且|而且|同时|并|再|还|以及|(?<![总之])和|且|、)"
                    rf"(?=(?:{_ACTION}|红|蓝|{_SOFT.pattern}|{_MUST.pattern}))")
_JOIN = re.compile(r"(?<= )(?:与|和|及|、|,)(?= )")
_NO_REPEAT = r"(?:不能|不许|别|不要|不得|不)(?:撞车?|重[样复叠合号]?)"
_DISTINCT = re.compile(r"蓝(?:号|球|色)?(?:要|需)?(?:各|互|互相|两两|彼此|相互)?"
                       rf"(?:{_NO_REPEAT}|不同|互异|(?:不能|别|不要|不得|不)(?:一样|相同))")
_INTERVAL = re.compile(r"(?:红(?:号|球|色)?的?)?(和值|总和|跨度|极差)(?:要|需|得)?(?:控制|保持|落)?(?:在|为|从|是|:)?"
                       r"(\d{1,3})(?:到|至|-|~|—|–)(\d{1,3})(?:之间)?")
_BLUE_AXIS = re.compile(r"蓝(?:号|球|色)?(?:要|是|选|用|只用|为)?([奇偶单双])[数号]?(?:[里中]任[意选][一1]个)?")
_AMOUNT = r"[0-6零一二两三四五六]"
_COUNT = re.compile(rf"(?:红[球号色])?(?:各|要有|有|选|只[选放留取用要]|要|刚好|恰好)?({_AMOUNT})[个颗枚]([奇偶单双大小])[数号]?(?:红球)?")
_COUNT_FIRST = re.compile(rf"红[球号色]的?([奇偶单双大小])(?:数|号)(?:得有|要有|有|为|是)({_AMOUNT})[个颗枚]")
_ZONES = re.compile(rf"(?:红球)?(?:三|3)区(?:比|比例)?(?:为|是|:)?({_AMOUNT})[:比/]({_AMOUNT})[:比/]({_AMOUNT})")
_LIMIT = re.compile(rf"(?:红球)?(?:不要|不许|不能|别|禁止|不准|无|没)(?:出现|有)?({_AMOUNT})?连号?")
_PREVIOUS = re.compile(r"(?:避开|排除|不选|不要)(?:上|前)期(?:的)?(?:全部|所有|任何)?(?:同色)?(?:球|号码|球号)?")
_OVERLAP = re.compile(rf"(?:每|任意|任何|两两|各注之间|随便挑)?(?P<red>红[球号色]?)?(?:最多|至多|不得超过)"
                      rf"(?:重复|重叠|重合|撞|共用|相同)({_AMOUNT})[个枚颗]?(?(red)(?:红[球号]?)?|红[球号]?)")
_DISJOINT = re.compile(r"(?:这的?|各注的?|各组的?|两两|任意)?红[球号色]?(?:相互|彼此|两两)?"
                       r"(?:完全|绝对)?(?:不|不能|不得|不要|别)(?:重[叠合复号]?|撞号?)")
_MINIMUM = r"至少|最少|不低于|不少于"
_FREQUENCY = re.compile(
    rf"(?:各有|要有|有)?(?:{_MINIMUM})(?:有)?({_AMOUNT})[个颗枚]?红(?:球|号)"
    rf"(?:在)?(?:样本|当前范围|开奖|近|最近|过去)?(?:中|里|内)?(?:各|每个)?"
    rf"(?P<before>{_MINIMUM})?(?:出现|开出?|抽出)(?:过|了)?(?P<after>{_MINIMUM})?"
    rf"(?P<hits>{_NUM})次(?P<suffix>或更多|及以上|以上)?"
)
# The same predicates can precede the requested red-ball count, or be
# applied after it. Only certify an explicit lower bound on appearances.
_HITS = rf"(?:在)?(?:近|最近|过去|样本)?(?:中|里|内)?(?:各|每个)?(?:出现|开出?)(?:过|了)?(?:{_MINIMUM})(?P<hits>{_NUM})次"
_FILTERED_REDS = re.compile(
    rf"(?:取|选|挑|保留|有|要有){_HITS}的(?:{_MINIMUM})?(?P<amount>{_AMOUNT})[个颗枚]红[球号]"
)
_RED_FILTER = re.compile(
    rf"红[色球号](?:先)?(?:确保有|保证有|需要有|至少有?)(?P<amount>{_AMOUNT})[个颗枚]{_HITS}"
)
_ELLIPSIS = re.compile(rf"(?:都|均)?(?:(?:{_SOFT.pattern}|{_MUST.pattern})?{_ACTION})(?:为|是)?(?:{_NUM})")
_SAME_VALUES = re.compile(rf"([红蓝])(?:的|球|号|色)?(?:这|那)?({_AMOUNT})[颗个枚](?:号|球)?(?:我)?(?:都|也)?({_ACTION})")
_SINGLE_VALUE = re.compile(rf"(?:这|那)(?:[一1])?[颗个枚]([红蓝])(?:球|号)(?:都|也)?({_ACTION})")
_POINTED_VALUE = re.compile(rf"(?P<colour>[红蓝])[球号色]?(?P<action>{_ACTION})(?:这|那)(?:[一1])?[颗个枚](?:球|号|数字|号码)")
_TOPIC = re.compile(r"(?:再|先|然后|接着)?(?:说到?|看|管|选|安排|关于|至于)?([红蓝])(?:的|球|号|色)(?:方面|先安排|部分|如下|先选|:)?")
_POINT_BACK = (rf"(?:前面|刚才|刚刚|之前|刚)(?:说|提到|给出)的"
               rf"(?:(?:这|那)?(?P<size>{_AMOUNT})|这|那)[个颗枚]")
_REUSE = re.compile(rf"(?P<colour>[红蓝])(?:球|号|色)?(?:就)?(?P<action>{_ACTION}){_POINT_BACK}(?:球|号)?")
_REUSE_AFTER = re.compile(rf"(?P<action>{_ACTION}){_POINT_BACK}(?P<colour>[红蓝])(?:球|号|色)")
_VALUES = rf"(?:这|那)(?P<size>{_AMOUNT})[个颗枚](?:球|号|数字|号码)?"
_LIST_BEFORE = re.compile(rf"(?P<colour>[红蓝][球号色]?)?(?:一律|都|均)?(?P<action>{_ACTION}){_VALUES}")
_LIST_AFTER = re.compile(rf"{_VALUES}(?:一律|都|均)?(?P<action>{_ACTION})")
_PAIR = re.compile(r"(?:红球)?(?:全(?:部)?(?:要|是|选|为|取)?[奇偶单双大小][数号]?|"
                   r"[一1][个颗枚][奇偶单双大小][数号]?(?:也|都)不(?:要|留|选|取|用|带)|"
                   r"[0-6零一二两三四五六][个颗枚]?[奇偶单双大小][数号]?(?:和|配|、)?[0-6零一二两三四五六][个颗枚]?[奇偶单双大小][数号]?)")


def _read(line: str) -> Fact | None:
    """Parse a complete, explicit instruction; never guess an omitted colour."""
    optional = _CONDITIONAL.fullmatch(line)
    if optional:
        line = optional[1]
    soft = bool(optional or _SOFT.search(line))
    if soft and _MUST.search(line):
        return None
    line = _SOFT.sub("", line)
    if soft:
        line = line.removeprefix("让")
    line = _MUST.sub("", line).strip("的")
    line = re.sub(r"(?<![个颗枚])都|均", "", line)
    if (m := _ALTERNATIVES.fullmatch(line)) and (m["choice"] == "要么") == (m["join"] == "要么"):
        return Fact("keep_blue", (int(m[2]), int(m[4])), soft)
    line = _FINAL_ACTION.sub(lambda m: "排除" if m[1] in ("不", "别") else "保留", line)
    if m := _BALL.fullmatch(line):
        actions = [v for v in (m["before"], m["middle"], m["after"]) if v]
        if len(actions) > 1:
            return None
        avoid = bool(actions and re.fullmatch(_AVOID, actions[0]))
        blue = m["colour"] == "蓝"
        if ("或" in m["list"] or m["choice"]) and not blue and not avoid:
            return None
        if avoid and m["choice"]:
            return None
        kind = ("avoid_" if avoid else "keep_") + ("blue" if blue else "red")
        values = tuple(_number(n) for n in re.findall(_NUM, m["list"]))
        return Fact(kind, values, soft)
    if _DISTINCT.fullmatch(line):
        return Fact("distinct_blue", (), soft)
    if _PREVIOUS.fullmatch(line):
        return Fact("avoid_previous", (), soft)
    if m := _OVERLAP.fullmatch(line):
        return Fact("overlap", (_number(m[2]),), soft)
    if _DISJOINT.fullmatch(line):
        return Fact("overlap", (0,), soft)
    if (m := _FREQUENCY.fullmatch(line)) and (m["before"] or m["after"] or m["suffix"]):
        return Fact("frequency", (_number(m[1]), _number(m["hits"])), soft)
    if (m := _FILTERED_REDS.fullmatch(line)) or (m := _RED_FILTER.fullmatch(line)):
        return Fact("frequency", (_number(m["amount"]), _number(m["hits"])), soft)
    if m := _BLUE_AXIS.fullmatch(line):
        return Fact("blue_odd", (int(m[1] in "奇单"),), soft)
    if (m := _COUNT.fullmatch(line)) or (m := _COUNT_FIRST.fullmatch(line)):
        amount, label = m.groups() if m.re is _COUNT else m.groups()[::-1]
        n = _number(amount)
        kind = "small" if label in "大小" else "odd"
        return Fact(kind, (n if label in "奇单小" else 6 - n,), soft)
    if m := _ZONES.fullmatch(line):
        return Fact("zones", tuple(_number(n) for n in m.groups()), soft)
    if m := _LIMIT.fullmatch(line):
        return Fact("run", (_number(m[1] or "二") - 1,), soft)
    if m := _INTERVAL.fullmatch(line):
        kind = "sum" if m[1] in ("和值", "总和") else "span"
        return Fact(kind, (int(m[2]), int(m[3])), soft)
    if _PAIR.fullmatch(line):
        counts = set(red_partitions(line))
        if len(counts) == 1:
            kind, n = counts.pop()
            return Fact(kind, (n,), soft)
    return None


@dataclass(slots=True)
class SourceFacts:
    rules: list[Requirement]
    complete: bool
    certified: set[str] = field(default_factory=set)
    local_references: set[int] = field(default_factory=set)
    withdrawn: dict[int, Requirement] = field(default_factory=dict)
    # An amendment or a qualification can depend on other clauses. The
    # model must actually cite the linked evidence, not just span it.
    dependencies: dict[int, tuple[int, ...]] = field(default_factory=dict)
    # Untranslated fragments keep their own subject and colour. They can
    # prompt a check but must never be executed or listed as verified.
    pending: dict[int, list[tuple[str, tuple[int, ...]]]] = field(default_factory=dict, repr=False)
    ambiguous_ball: bool = False

    def required_sources(self, requirement: Requirement) -> tuple[int, ...]:
        """Require a link only on the predicate it qualifies.

        A later self-contained predicate may share the subject of a
        revision. It does not inherit the revision's value or dependencies.
        """
        end = requirement.sources[-1]
        if end in self.dependencies or self.dependencies.get(end - 1) == (end,):
            return requirement.sources
        return (end,)

    def spec(self, count: int) -> SolveSpec | None:
        rules = [SolveRule(target=t, kind=r.fact.kind, values=list(r.fact.values), soft=r.fact.soft)
                 for r in self.rules for t in r.targets]
        return SolveSpec(count=count, rules=rules) if rules else None


@dataclass(slots=True)
class _BallContext:
    """Resolve topic, recipients and ball values independently of one another."""

    topic: tuple[str, int] | None = None
    sentence: int = 1
    mentions: list[tuple[str, tuple[int, ...], int]] = field(default_factory=list)
    ambiguous: set[str] = field(default_factory=set)

    def uncertain(self, line: str) -> None:
        # An unparsed number can compete with a known antecedent. A later
        # reference must not skip it to find a more convenient match.
        if re.search(_NUM, line):
            self.ambiguous.update(re.findall("[红蓝]", line) or "红蓝")

    def remember(self, fact: Fact, number: int) -> None:
        if fact.kind in ("keep_red", "avoid_red", "keep_blue", "avoid_blue"):
            colour = "蓝" if fact.kind.endswith("_blue") else "红"
            self.mentions.append((colour, fact.values, number))

    def resolve(self, line: str, positioned: bool, number: int) -> tuple[Fact, int] | None:
        # The new clause must supply its own action and strength. A
        # topic can supply a colour, never a ticket index or a ball value.
        if self.topic and positioned:
            colour, source = self.topic
            coloured = colour + line
            if colour == "蓝":
                # A single blue can itself be odd or even. The same words
                # without a heading can describe a count among six reds.
                axis = _SOFT.sub("", _MUST.sub("", line))
                if re.fullmatch(r"(?:选|用|要|给)?(?:[一1][个颗枚])?[奇偶单双][数号]?", axis):
                    if _SOFT.search(line) and _MUST.search(line):
                        return None
                    return Fact("blue_odd", (int(bool(re.search("[奇单]", axis))),), bool(_SOFT.search(line))), source
            pool = _BALL.fullmatch(coloured) if colour == "蓝" else None
            if (_ELLIPSIS.fullmatch(line) or _BLUE_AXIS.fullmatch(coloured) or (pool and pool["choice"])) and (
                    fact := _read(coloured)):
                return fact, source
        if m := _REUSE.fullmatch(line) or _REUSE_AFTER.fullmatch(line) or _POINTED_VALUE.fullmatch(line):
            colour = m["colour"]
            choices = [(values, i) for c, values, i in self.mentions if colour == c]
            if colour in self.ambiguous or len(choices) != 1:
                return None
            values, source = choices[0]
        elif (m := _LIST_BEFORE.fullmatch(line)) or (m := _LIST_AFTER.fullmatch(line)):
            # A new colour may reuse an entire, consecutive group of explicit
            # values. Do not select a subset or borrow the previous verb.
            explicit = m.groupdict().get("colour")
            if not self.mentions or not (explicit or self.topic):
                return None
            colour = explicit[0] if explicit else self.topic[0]
            recent = [entry for entry in self.mentions if entry[2] >= self.sentence]
            if recent:
                source = recent[0][2]
                if (any(c != recent[0][0] for c, _, _ in recent)
                        or [i for _, _, i in recent] != list(range(source, number))):
                    return None
                if not explicit:
                    source = min(source, self.topic[1])
            elif self.topic and not explicit and all(c != colour and i < self.topic[1] for c, _, i in self.mentions):
                # A separate colour heading can refer to the previous block.
                recent = self.mentions
                source = recent[0][2]
            else:
                return None
            if recent[0][0] in self.ambiguous:
                return None
            values = tuple(dict.fromkeys(n for _, group, _ in recent for n in group))
        else:
            return None
        if len(values) != _number(m.groupdict().get("size") or "一"):
            return None
        fact = _read(colour + m["action"] + "、".join(map(str, values)))
        return (fact, source) if fact else None


_TENTATIVE = re.compile(
    r"([红蓝])(?:色|球|号)?(?:本来?想|原[本来]?想|原[本来]?打算|原计划)(?:定|固定|选|用|留)(?:为|在)?(\d{1,2})号?"
)
_INITIAL_GROUP = re.compile(
    rf"^({_NUM}{_TICKET}的?[红蓝][球号色]?)(?:原本|本来|起初|最初)(?=(?:都|均)(?:固定|选|用|留))"
)
_PRIOR_TICKET = re.compile(
    r"上[一1]?(?:次|回)(?!开奖)|之前|前面那|(?:旧|原|上一?)(?:方案|票|版|注)|已存|号码单|沿用|同上"
    rf"|[这那上](?:{_NUM})?{_TICKET}"
)
_RETRACT = re.compile(r"算了|等等|不对|作废|撤回|我改主意了")
_REPLACEMENT = re.compile(
    r"(?:只[有是]?|仅|就|则|再)?(?:把|将)?的?(?:(?P<colour>[红蓝])(?:色|球|号)?(?:里的?|的)?|它)?"
    r"(?:其中的?|原来[的用]?|原先的?|原本的?|从|(?P<point>(?:刚才|刚刚)(?:说|写|提到)?的))?"
    r"(?:(?P<old>\d{1,2})号?)?"
    r"(?:改|换)(?:为|成|定|选|用)(?P<new>\d{1,2})号?(?:,(?P<retain>\d{1,2})(?:还要|不变|保留|照旧))?"
)
_RETIRED_VALUE = re.compile(r"(?:(?:刚才|刚刚|前面|之前)(?:说|提到|写)的)?(?:那个|那颗)?(\d{1,2})号?"
                            r"(?:说错|写错|填错|搞错|不要|作废)了?")
_RELAX = re.compile(r"(?:这(?:条|个|点|项|一条|个要求)?|上面这条|实在|但|只是|的|我|都|也)*"
                    r"(?:(?:做不到|达不到|办不到|不满足|满足不了|留不了|选不了|不行|没法满足)"
                    r"(?:这(?:点|个|条|项|个要求))?(?:我|也|都|就)*(?:可以|行|没关系|接受|能接受|算了)"
                    r"|不强求|不是(?:硬性?要求|必须的?)|可(?:以)?放宽|(?:只)?是偏好|能满足最好)")


def _modifier(parts: dict[str, str], n: int, count: int, targets: tuple[int, ...]) -> bool:
    if n >= len(parts):
        return False
    following = scope(parts[str(n + 1)], count)
    return (not following.targets or following.targets == set(targets)) and bool(
        _RELAX.fullmatch(following.rest.strip(_EDGE + " ")))


def shared_scope(text: str, count: int) -> bool:
    """Use the same reset for live bindings, literal requirements and open checks."""
    if _ALL_SLOTS.search(text):
        return True
    batch = _SCOPE.search(text)
    return bool(batch and _number(batch[1]) == count)


def _changes(parts: dict[str, str], count: int, source: SourceFacts) -> dict[int, Requirement]:
    """Apply a change only to a unique live binding of the named slots/value."""
    if not any(re.search("改|换", part) for part in parts.values()):
        return {}
    changes = {}
    active: dict[int, tuple[Fact, frozenset[int]]] = {}
    all_slots = frozenset(range(1, count + 1))
    previous_targets = frozenset()
    # Read relative positions first. A centered slot is not a reference
    # to a previous ticket, even if its surface form includes 那注.
    standalone = not _PRIOR_TICKET.search(scope("".join(parts.values()), count).rest)
    for key, part in parts.items():
        n = int(key)
        current = _text(part).strip(_EDGE)
        # Only a stated group, colour and common initial choice can
        # supply this binding. Keep the verbatim clause for source checks.
        if standalone:
            current = _INITIAL_GROUP.sub(r"\1", current)
        clause = scope(current, count)
        text = clause.rest.replace(" ", "").removeprefix("的")
        inherited = previous_targets if n > 1 and parts[str(n - 1)].rstrip().endswith(("，", ",")) else frozenset()
        shared = shared_scope(current, count)
        previous_targets = clause.targets or (frozenset() if shared else inherited)
        if _REMAINING.search(current):
            continue
        new = _REPLACEMENT.fullmatch(text)
        if not new:
            # Only literal hard selections can be removed. A mere mention,
            # exclusion, preference or blue pool is not a prior selection.
            original = _ALL_SLOTS.sub("", text).removeprefix("的")
            if shared and not clause.targets:
                original = _UNIT.sub(lambda m: "" if m[2] != "期" and _number(m[1]) == count else m[0], original)
            original = re.sub(r"(?<=[红蓝色球号])先|^先", "", re.sub("都|均", "", original))
            original = re.sub(r"(?<=[红蓝色球号])定(?=\d)", "定为", original)
            if prior := _TENTATIVE.fullmatch(original):
                original = prior[1] + prior[2]
            old = _read(original)
            if (old and not old.soft and old.kind in ("keep_red", "keep_blue")
                    and (old.kind == "keep_red" or len(old.values) == 1)
                    and not (inherited and not clause.targets and not shared)
                    and not _modifier(parts, n, count, tuple(clause.targets))):
                active[n] = (old, clause.targets or all_slots)
            continue

        if n == 1 or (not clause.targets and count > 1):
            continue
        cue = _text(parts[str(n - 1)]).strip(_EDGE)
        named = _RETIRED_VALUE.fullmatch(cue)
        adjacent = n - 2 if named or _RETRACT.fullmatch(cue) else n - 1
        if named and new["old"] and int(named[1]) != int(new["old"]):
            continue
        literal = new["old"] or (named[1] if named else None)
        changed = clause.targets or all_slots
        candidates = []
        for i, (old, group) in active.items():
            if i != adjacent and not clause.targets and not literal:
                continue
            if not changed <= group or (new["colour"] and (new["colour"] == "蓝") != (old.kind == "keep_blue")):
                continue
            if literal and int(literal) not in old.values:
                continue
            candidates.append(i)
        if len(candidates) != 1:
            continue
        previous, = candidates
        old, group = active[previous]
        # A pointed number must be present in the immediately preceding
        # choice. No intervening clause or model citation supplies history.
        if new["point"] and (not standalone or count != 1 or not new["old"] or previous != n - 1
                             or len(set(old.values)) != len(old.values)):
            continue
        # Removing a member of a multi-value selection from only some
        # tickets would require two separate residual groups.
        if len(old.values) > 1 and (not literal or group != changed):
            continue
        value = int(new["new"])
        limit = 33 if old.kind == "keep_red" else 16
        removed = int(literal) if literal else old.values[0]
        if value in old.values or not all(1 <= ball <= limit for ball in (*old.values, value)):
            continue
        retained = tuple(v for v in old.values if v != removed)
        if new["retain"] and int(new["retain"]) not in retained:
            continue
        targets = tuple(sorted(clause.targets)) or (0,)
        source.withdrawn[previous] = Requirement(Fact(old.kind, (removed,), False), targets, (previous,))
        active.pop(previous)
        changes.pop(previous, None)
        if retained:
            changes[previous] = Requirement(Fact(old.kind, retained, False), targets, (previous,))
        elif remaining := group - changed:
            active[previous] = old, remaining
            changes[previous] = Requirement(old, tuple(sorted(remaining)), (previous,))
        if named:
            source.local_references.add(n - 1)
        if new["point"]:
            source.local_references.add(n)
        sources = (previous, n - 1, n) if named else ((previous, n) if not new["colour"] or literal else (n,))
        if len(sources) > 1:
            source.dependencies[n] = sources[:-1]
        changes[n] = Requirement(Fact(old.kind, (value,), False), targets, sources)
    return changes


def source_facts(question: str, count: int) -> SourceFacts:
    parts = clauses(question)
    stages = staged_targets(parts)
    result = SourceFacts([], True)
    changes = _changes(parts, count, result)
    all_slots = set(range(1, count + 1))
    seen: set[int] = set()
    owner = None
    antecedent = None
    context = _BallContext()
    normalized = _text(question)
    vector = ordered_blues(question, count)
    axes = {kind for kind, pattern in _MEASURES.items() if pattern.search(normalized)}
    axis = axes.pop() if len(axes) == 1 else None
    axis_source = None
    sentence_start = True
    for key, part in parts.items():
        if sentence_start:
            context.sentence = int(key)
            owner = antecedent = context.topic = None
        sentence_start = part.rstrip().endswith(("。", "!", "！", "?", "？", ";", "；", "\n"))
        prior, antecedent = antecedent, None
        number = int(key)
        text = _text(part).strip(_EDGE)
        if number in result.withdrawn and number not in changes:
            result.complete = False
            continue
        if replacement := changes.get(number):
            result.rules.append(replacement)
            result.certified.add(part.strip().strip(_EDGE).strip())
            owner = (replacement.targets, number) if replacement.targets != (0,) else None
            seen.update(t for t in replacement.targets if t)
            context.topic = None
            context.remember(replacement.fact, number)
            antecedent = replacement.fact
            continue
        if topic := _TOPIC.fullmatch(text):
            context.topic = (topic[1], number)
            owner = None
            result.complete = False
            continue
        if context.topic and ("红" in text or "蓝" in text):
            context.topic = None
        fragment = scope(text, count)
        positions = fragment.targets or frozenset(stages.get(number, ()))
        if axis and _MEASURES[axis].search(text):
            axis_source = number
        shared = shared_scope(text, count)
        remainder = _REMAINING.search(text)
        if remainder and not positions:
            if remainder[0].startswith("另") and not seen:
                # “一注…另一注…” may be an unordered pair. A complement
                # requires an independently identified ticket first.
                context.uncertain(text)
                result.complete = False
                continue
            positions = all_slots - seen
            if not positions or (remainder[1] and _number(remainder[1]) != len(positions)):
                raise ValueError("ambiguous remaining positions")
        if positions:
            seen.update(positions)
            owner = (tuple(sorted(positions)), number)
        elif shared:
            owner = None
        body = _JOIN.sub("", fragment.rest)
        if len(positions) > 1 and re.search(r" \S+ ", body):
            # Separate subjects linked to separate verbs cannot be merged.
            owner = None
            context.uncertain(body)
            result.complete = False
            continue
        # Remove an explicit batch total before stripping units. Otherwise
        # its verb can look like a request for a sum of six red balls.
        line = _ALL_SLOTS.sub("", _TOTAL.sub("", body.replace(" ", "")))
        if positions:
            line = line.removeprefix("仅")
        line = re.sub(r"(上|前)[一1]期", r"\1期", line)
        line = _UNIT.sub("", line).strip("的:")
        # With a stated topic the verb in “第一注选…” is the action,
        # not a lead-in to a new request.
        if not (positions and context.topic and _ELLIPSIS.fullmatch(line)) and not _FILTERED_REDS.fullmatch(line):
            line = _LEAD.sub("", line).strip("的:")
        if positions:
            # A bare 不是 can introduce a correction or a choice. Only
            # certify it as an exclusion under an explicit obligation.
            if line.startswith(("同时", "并且")) or _MUST.search(line):
                line = line.replace("不是", "排除")
            line = re.sub(r"^(?:同时|再|并且|另外)", "", line)
        if line:
            known = True
            if vector and not owner and ordered_blues(text, count) == vector:
                for i, value in enumerate(vector, 1):
                    fact = Fact("keep_blue", (value,), bool(_SOFT.search(text)))
                    result.rules.append(Requirement(fact, (i,), (number,)))
                # The list is already bound by position. Do not turn it
                # back into a shared choice, but check any other predicates.
                remainder = _LIST.sub("", line, count=1)
                result.pending[number] = [(remainder, (0,))]
                context.uncertain(line)
                result.complete = False
                continue
            pieces = _SPLIT.split(line)
            qualified = len(pieces) == 1 and _modifier(parts, number, count, owner[0] if owner else (0,))
            if qualified and not _MUST.search(line) and not _SOFT.search(line) and not _CONDITIONAL.search(line):
                result.dependencies[number] = (number + 1,)
            for piece in pieces:
                blue_topic = context.topic and context.topic[0] == "蓝" and positions and not re.search("[红蓝]", piece)
                fact = _read(piece)
                if blue_topic and fact and fact.kind in ("odd", "small"):
                    fact = None
                source = number
                if not fact and len(pieces) == 1 and (resolved := context.resolve(piece, bool(positions), number)):
                    fact, source = resolved
                    if _REUSE.fullmatch(piece) or _REUSE_AFTER.fullmatch(piece):
                        result.local_references.add(number)
                # A single adjacent, explicit ball instruction may provide
                # the missing colour OR values, never the action or strength.
                if not fact and prior and len(pieces) == 1:
                    if positions and _ELLIPSIS.fullmatch(piece):
                        fact = _read(("蓝" if prior.kind.endswith("_blue") else "红") + piece)
                    elif (m := _SAME_VALUES.fullmatch(piece)) and _number(m[2]) == len(prior.values):
                        fact = _read(m[1] + "、".join(map(str, prior.values)) + m[3])
                    elif ((m := _SINGLE_VALUE.fullmatch(piece)) and len(prior.values) == 1
                          and (m[1] == "蓝") == prior.kind.endswith("_blue")):
                        fact = _read(m[1] + str(prior.values[0]) + m[2])
                    if fact:
                        source = number - 1
                if not fact and positions and axis_source and re.fullmatch(r"(?:在)?\d{1,3}(?:到|至|[-~—–])\d{1,3}", piece):
                    fact = _read(("跨度" if axis == "span" else "和值") + piece)
                    source = axis_source
                if not fact:
                    if _POINTED_VALUE.fullmatch(piece):
                        result.ambiguous_ball = True
                    targets = owner[0] if owner else (0,)
                    # Conjoined predicates can have a single explicit
                    # colour. Bind it only when there is no competitor.
                    colours = set(re.findall("[红蓝]", line))
                    inherited = next(iter(colours)) if len(colours) == 1 and len(pieces) > 1 else ""
                    topic = "蓝" if blue_topic else inherited
                    pending = (topic + "球" if topic and not re.search("[红蓝]", piece) else "") + piece
                    result.pending.setdefault(number, []).append((pending, targets))
                    context.uncertain(piece)
                    known = False
                    result.complete = False
                    continue
                if ((fact.kind == "avoid_previous" and owner)
                        or (fact.kind == "overlap" and positions and len(positions) != count)):
                    result.complete = known = False
                    continue
                targets, subject = owner if owner and fact.kind not in ("distinct_blue", "overlap") else ((0,), number)
                if number in result.dependencies:
                    fact = Fact(fact.kind, fact.values, True)
                sources = tuple(sorted({subject, source, number, *result.dependencies.get(number, ())}))
                result.rules.append(Requirement(fact, targets, sources))
                context.remember(fact, number)
                if (source == number and len(pieces) == 1
                        and fact.kind in ("keep_red", "avoid_red", "keep_blue", "avoid_blue")):
                    antecedent = fact
            if known:
                result.certified.add(part.strip().strip(_EDGE).strip())
    return result


def _coverage(fact: Fact, targets: tuple[int, ...], count: int):
    for atom in _atoms(fact):
        for target in (range(1, count + 1) if targets == (0,) else targets):
            yield atom, target


def redundant_targets(spec: SolveSpec) -> set[int]:
    """Find per-ticket hard conditions already required on *every* ticket."""
    common = set()
    for rule in spec.rules:
        if not rule.target and not rule.soft:
            common.update(_atoms(Fact(rule.kind, tuple(rule.values), False)))
    # Preferences may have their own priority. Never split a blue pool
    # into singletons or erase part of a mixed requirement.
    return {i for i, rule in enumerate(spec.rules)
            if rule.target and not rule.soft
            and common.issuperset(_atoms(Fact(rule.kind, tuple(rule.values), False)))}


def mismatch(source: SourceFacts, spec: SolveSpec, evidence: list[str], question: str) -> tuple[str, str] | None:
    """Return only a local stage and a fixed diagnostic, never a proposed value."""
    parts = clauses(question)
    expected: dict[tuple[Fact, int], set[int]] = {}
    for rule in source.rules:
        for key in _coverage(rule.fact, rule.targets, spec.count):
            expected.setdefault(key, set()).add(rule.sources[-1])
    if not expected:
        return None
    actual = {}
    for rule, quote in zip(spec.rules, evidence):
        fact = Fact(rule.kind, tuple(rule.values), rule.soft)
        for old in source.withdrawn.values():
            if (fact.kind == old.fact.kind and old.fact.values[0] in fact.values
                    and (rule.target == 0 or old.targets == (0,) or rule.target in old.targets)):
                return "PLAN_BALL", "extra"
        for key in _coverage(fact, (rule.target,), spec.count):
            actual.setdefault(key, []).append(quote)

    def stage(fact: Fact) -> str:
        return "PLAN_BALL" if fact.kind.startswith(("keep_", "avoid_")) else "PLAN_MEASURE"

    for (fact, target), indices in expected.items():
        quotes = actual.get((fact, target))
        if not quotes:
            if (Fact(fact.kind, fact.values, not fact.soft), target) in actual:
                return stage(fact), "strength"
            if any(other == fact for other, _ in actual):
                return "PLAN_TARGET", "assignment"
            return stage(fact), "missing"
        references = [parts[str(i)].strip().strip(_EDGE).strip() for i in indices]
        if any(not any(ref in quote or quote in ref for ref in references) for quote in quotes):
            return "PLAN_EVIDENCE", "source"
    for key, quotes in actual.items():
        if key in expected:
            continue
        # An unknown phrase leaves room for a new condition, but it cannot
        # justify a condition citing only a different, fully parsed clause.
        if source.complete or not source.certified.isdisjoint(quotes):
            return stage(key[0]), "extra"
    return None
