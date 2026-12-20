"""Relationships between clauses for checking the model's source selections.

A link narrows what an interpretation can mean. It is never a solver rule.
Keep the source numbers so the same relationship can be checked again on
correction and when the preview is reconstructed from verbatim excerpts.
"""
import re
from dataclasses import dataclass

from .plan_facts import SourceFacts
from .plan_quantities import distribution_values, zone_counts
from .plan_sources import _EDGE, _NUM, _number, _text, scope

_POINT = re.compile(r"(?:它(?:们)?|该号|此号|[这那](?:(?P<size>[一二两三四五六1-6])?[个颗枚](?:[红蓝]?[球号]|数字|号码)?|些(?:数字|号|球)|俩))")
_SKIP = re.compile(r"排除|剔除|避开|绕开|去掉|拿掉|不要|别(?:选|用|放|带|留|要)|不(?:用|留|选|带|含|放)|禁用")
_KEEP = re.compile(r"要有|保留|留下?|带上?|固定|选用?|要|锁定|放进|照用")
_ONCE = re.compile(r"(?:每[个颗枚种](?:号|球|数字)?|各|一个不漏)(?:都|只|各|分别)?(?:用|出现|选|取|分配)[一1]次")
_RELATION = re.compile(r"不(?:能|要|许|可)?(?:有|是|用|选)?(?:同一|重[复样号]|一样|相同)|各不相同|互异|错开|别重")
_STOP = re.compile(r"[。!?；;！？\n]$")
_NAMES = re.compile(r"(?:分别|依次|按顺序)(?:叫|称作|记作|标为|命名为)([\u4e00-\u9fffA-Za-z、]{2,32})")


@dataclass(frozen=True)
class Reference:
    source: int
    kind: str
    values: tuple[int, ...]


class Context:
    def __init__(self, parts: dict[str, str], facts: SourceFacts, count: int):
        self.parts = parts
        self.count = count
        self.text = {int(i): _text(v).strip(_EDGE) for i, v in parts.items()}
        self.facts = facts
        self.names = {}
        # Named tickets must be declared together, in order and exactly once.
        names = [(i, m[1]) for i, t in self.text.items() if (m := _NAMES.fullmatch(t))]
        if len(names) == 1:
            source, text = names[0]
            labels = text.split("、") if "、" in text else list(text)
            if all(labels) and len(set(labels)) == len(labels) == count:
                self.names = {name: (source, i) for i, name in enumerate(labels, 1)}

    def named_target(self, index: int) -> tuple[int, int] | None:
        matches = [ref for name, ref in self.names.items() if ref[0] < index and self.text[index].startswith(name)]
        return matches[0] if len(matches) == 1 else None

    def neighbour(self, index: int, step: int) -> str:
        """Only cross a comma. A full stop resets an implicit subject."""
        other = index + step
        if other not in self.text or _STOP.search(self.parts[str(min(index, other))].rstrip(" \t\r")):
            return ""
        return self.text[other]

    def shared_colour(self, index: int, text: str) -> str | None:
        if re.search("[红蓝]", text):
            return None
        prior = self.neighbour(index, -1)
        colours = set(re.findall("[红蓝]", prior))
        return next(iter(colours)) if len(colours) == 1 else None

    def inherited_colour(self, index: int, text: str) -> str | None:
        """A parallel selection can inherit a topic, never a value or verb."""
        if not (scope(self.text[index], self.count).targets or self.named_target(index)):
            return None
        colour = self.shared_colour(index, text)
        if colour and not re.search(r"换成|改成", text):
            return colour
        return None

    def reference(self, index: int, text: str) -> Reference | None:
        """A pointed phrase needs one unambiguous set and its own action."""
        point = _POINT.search(text)
        if not point or re.search(r"\d", text[:point.start()] + text[point.end():]):
            return None
        avoid = _SKIP.search(text)
        if not avoid and not _KEEP.search(text):
            return None
        size = _number(point["size"]) if point["size"] else (2 if "俩" in point[0] else 1)
        colours = set(re.findall("[红蓝]", text))
        if len(colours) > 1:
            return None
        prior = [(r.sources[-1], r.fact) for r in self.facts.rules
                 if r.sources[-1] < index and r.fact.kind.startswith(("keep_", "avoid_"))]
        # Only a unique set of the requested size can be reused. A competing
        # incomplete mention is not permission to pick any earlier number.
        if len(prior) != 1:
            return None
        source, fact = prior[0]
        if any(re.search(_NUM, scope(self.text[i], self.count).rest) for i in range(source + 1, index)):
            return None
        plural = "它们" in point[0] or "些" in point[0]
        if (plural and len(fact.values) < 2) or (not plural and len(fact.values) != size):
            return None
        colour = ("blue" if "蓝" in colours else "red") if colours else fact.kind.split("_")[1]
        return Reference(source, ("avoid_" if avoid else "keep_") + colour, fact.values)

    def distinct(self, index: int, text: str) -> bool:
        return (self.count > 1 and self.shared_colour(index, text) == "蓝"
                and bool(_RELATION.search(text) or _ONCE.search(text)))

    def assignment(self, index: int, values: tuple[int, ...]) -> int | None:
        """One use per value means a permutation only for a full pool."""
        if self.count > 1 and len(values) == self.count:
            if _ONCE.search(self.text[index]):
                return index
            if _ONCE.search(self.neighbour(index, 1)):
                return index + 1
        return None

    def distribution(self, index: int, targets: tuple[int, ...]) -> tuple[tuple[int, ...], tuple[int, ...]]:
        """The counts may be one ordered sequence or three named regions."""
        amounts = []
        for i in range(index + 1, index + 4):
            if i not in self.text or not self.neighbour(i, -1):
                return (), ()
            fragment = scope(self.text[i], self.count)
            if fragment.targets and fragment.targets != set(targets):
                return (), ()
            amounts.append(fragment.rest.strip())
            if len(amounts) == 1 and (values := distribution_values(amounts[0])):
                return values, (i,)
        values = zone_counts(amounts)
        return values, tuple(range(index + 1, index + 4)) if values else ()

    def frequency_tail(self, index: int, targets: tuple[int, ...]) -> str:
        """A count after a frequency predicate must concern the same owner."""
        following = self.neighbour(index, 1)
        if not following or re.search("蓝|奇|偶|小号|大号|连号|重复|和值|跨度|区", following):
            return ""
        fragment = scope(following, self.count)
        if fragment.targets and fragment.targets != set(targets):
            return ""
        return fragment.rest if re.search(rf"(?:{_NUM})[颗枚个]", fragment.rest) else ""
