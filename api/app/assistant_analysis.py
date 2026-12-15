"""Aggregate only verified draws in the selected window. No issue IDs or draw rows leave this module."""

from typing import TYPE_CHECKING

from .models import MAX_HISTORY, Issue, Model

if TYPE_CHECKING:
    from .assistant_models import DrawFrequencies


def _mean(total: int, size: int) -> float:
    # Round positive numbers to tenths, with ties up, matching the browser.
    return ((total * 20 + size) // (2 * size)) / 10


def _distribution(values: list[int]) -> tuple[int, int, float]:
    return min(values), max(values), _mean(sum(values), len(values))


class DrawAnalysis(Model):
    sum: tuple[int, int, float]
    span: tuple[int, int, float]
    odd_even: tuple[int, int]
    small_large: tuple[int, int]
    zones: tuple[int, int, int]
    consecutive: int
    repeat: tuple[int, int]
    skipped: int
    gaps: int

    def check(self, stats: "DrawFrequencies") -> None:
        """Constrain the compact wire representation before any provider reservation."""
        n, counts = stats.sample_size, stats.red_counts
        length = n + self.skipped
        if not (0 < n <= length <= MAX_HISTORY and 0 <= self.gaps < length
                and 0 <= self.consecutive <= n
                and max(0, n - 1 - self.skipped - self.gaps) <= self.repeat[1] <= min(n - 1, length - 1 - self.gaps)
                and 0 <= self.repeat[0] <= self.repeat[1]):
            raise ValueError("形态统计期数异常")
        total = sum(k * count for k, count in enumerate(counts, 1))
        if (self.odd_even != (sum(counts[::2]), sum(counts[1::2]))
                or self.small_large != (sum(counts[:16]), sum(counts[16:]))
                or self.zones != (sum(counts[:11]), sum(counts[11:22]), sum(counts[22:]))
                or self.sum[2] != _mean(total, n)):
            raise ValueError("形态统计与红球次数不符")
        for (low, high, mean), minimum, maximum in ((self.sum, 21, 183), (self.span, 5, 32)):
            if not (minimum <= low <= mean <= high <= maximum and mean == round(mean, 1)
                    and (n > 1 or low == high)):
                raise ValueError("形态统计取值异常")


def summarize(rows: list[Issue]) -> DrawAnalysis:
    sums, spans = [], []
    odd = small = consecutive = repeat = comparable = gaps = 0
    zones = [0, 0, 0]
    previous = None
    for row in rows:
        gap = previous is not None and (row.gap_before or row.previous_code != previous.code)
        gaps += int(gap)
        if row.result_state == "verified":
            reds = row.reds
            sums.append(sum(reds))
            spans.append(reds[-1] - reds[0])
            for ball in reds:
                odd += ball % 2
                small += int(ball <= 16)
                zones[(ball - 1) // 11] += 1
            consecutive += int(any(b == a + 1 for a, b in zip(reds, reds[1:])))
            if previous and not gap and previous.result_state == "verified":
                comparable += 1
                repeat += int(any(ball in previous.reds for ball in reds))
        previous = row

    if not sums:
        raise ValueError("范围内没有已核实的开奖")
    balls = 6 * len(sums)
    return DrawAnalysis(
        sum=_distribution(sums), span=_distribution(spans),
        odd_even=(odd, balls - odd), small_large=(small, balls - small), zones=tuple(zones),
        consecutive=consecutive, repeat=(repeat, comparable), skipped=len(rows) - len(sums), gaps=gaps,
    )
