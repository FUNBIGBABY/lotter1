"""Independent ticket checks. Synthetic draws only, no provider or database."""

from collections import Counter
from dataclasses import replace
from itertools import groupby
from random import Random

import pytest

from app.assistant_models import Candidate, DrawFrequencies, PreviousReply, explain_picks
from app.assistant_text import validate_answer
from app.service import ApiError
from app.ticket_facts import frequency_order, frequency_ticket, ticket_facts, validate_ticket_request
from tests.test_assistant_analysis import check, context


def sample() -> DrawFrequencies:
    # Positions 6 and 7 tie on red, as do both leading blues.
    draws = [([1, 4, 5, 6, 20, 33], 12), ([1, 4, 5, 7, 20, 33], 2)]
    red = Counter(n for group, _ in draws for n in group)
    blue = Counter(b for _, b in draws)
    return DrawFrequencies(sample_size=len(draws),
                           red_counts=[red[i] for i in range(1, 34)],
                           blue_counts=[blue[i] for i in range(1, 17)])


STATS = sample()
TRIAL = Candidate(reds=[5, 9, 14, 18, 25, 31], blue=7)
BALANCED = Candidate(reds=[5, 11, 14, 20, 27, 32], blue=8)


def test_live_single_pick_checks_trial_32_even_when_the_answer_makes_no_specific_claims():
    request = "帮我选一注，让红球有3个奇数3个偶数，和值95到105，别有连号。"
    ctx = replace(context(), question=request, required_reds=())
    answer = "这是一注参考。"
    with pytest.raises(ApiError, match="INVALID_SUGGESTION"):
        check(ctx, answer, TRIAL.model_dump())
    valid = Candidate(reds=[4, 9, 14, 18, 25, 31], blue=7)
    assert check(ctx, answer, valid.model_dump()) == valid
    assert check(ctx, "未找到合适的号码。") is None
    assert check(replace(ctx, analysis=None), answer, TRIAL.model_dump()) == TRIAL
    why = replace(ctx, question="为什么说上一注是三奇三偶？请按原来的号码再列一遍。")
    assert check(why, answer, TRIAL.model_dump()) == TRIAL


def test_red_shape_uses_six_reds_only_and_counts_runs_even_at_edges():
    rng = Random(12)
    cases = [[1, 2, 3, 4, 5, 6], [28, 29, 30, 31, 32, 33], [11, 12, 16, 17, 22, 23]]
    cases += [sorted(rng.sample(range(1, 34), 6)) for _ in range(120)]
    for reds in cases:
        ticket = Candidate(reds=reds, blue=16)
        facts = ticket_facts(ticket)
        assert facts == ticket_facts(Candidate(reds=reds, blue=1))
        assert (facts.total, facts.span) == (sum(reds), max(reds) - min(reds))
        assert facts.odd_even == tuple(len(set(reds) & set(range(i, 34, 2))) for i in (1, 2))
        assert facts.small_large == (len(set(reds) & set(range(1, 17))), len(set(reds) & set(range(17, 34))))
        assert facts.zones == tuple((Counter((n - 1) // 11 for n in reds))[i] for i in range(3))
        assert facts.longest_run == max(len(list(g)) for _, g in groupby(enumerate(reds), lambda p: p[1] - p[0]))


@pytest.mark.parametrize("text", [
    "帮我选一注，让红球有3个奇数3个偶数，和值95到105，别有连号。",
    "三奇三偶", "3奇3偶", "三个奇数和三个偶数", "奇偶比３：３", "奇偶3比3", "单双比例1:1",
    "红球全是奇数的", "蓝球取偶数", "蓝球要双数", "和值103", "和值在90到100之间", "跨度为20",
    "奇偶比2:4", "大小比4:2", "两个小号四个大号", "红球三区各取一个", "三个奇数三个偶数并解释理由",
    "给我一注，和值要在110到120之间", "三区各1", "全偶", "蓝球一定要双数",
    "这一注要求红球 3 个奇数，3 个偶数。", "这注必须三奇三偶，请解释为什么这么选",
])
def test_rejects_disallowed_numbers_even_with_an_uninformative_answer(text):
    with pytest.raises(ValueError):
        validate_ticket_request(text, TRIAL, STATS)


@pytest.mark.parametrize("text", [
    "奇偶比4:2，大小比3:3，红球三区各两枚，蓝球选奇数", "四奇两偶，别有连号", "三个小号三个大号",
    "和值102，跨度26", "和值在95至102之间，跨度26~28", "三区比例2/2/2",
    "上次三奇三偶，这次改成4奇2偶", "查一下近20期有几期奇偶比3:3，然后推荐一注",
    "按近20期平均和值95选一注", "希望你解释一下为什么大家喜欢三奇三偶。",
    "请排除红球03、06，蓝球不要16，近30期开过几次？", "我不是要三奇三偶", "不要奇偶比3:3",
    "红球最好全是奇数，尽量和值90到100，蓝球不一定要偶数", "看近30期，和值90左右", "跨度20期出现过几次",
    "不要求蓝球为偶数", "蓝球固定07，保留红球05，给我一注。", "查一下频次最高的红球。",
    "上期三奇三偶，这期选一注新的", "为什么这注不是三奇三偶？",
])
def test_permits_compatible_tickets_and_does_not_invent_hard_rules(text):
    validate_ticket_request(text, TRIAL, STATS)


def test_checked_words_for_partition_and_blue_parity():
    text = "我想要一注红球三区各取两个、蓝球取偶数，给我看看搭配思路。"
    validate_ticket_request(text, BALANCED, STATS)
    for wrong in (Candidate(reds=BALANCED.reds, blue=15), Candidate(reds=[5, 11, 12, 14, 20, 32], blue=8)):
        with pytest.raises(ValueError):
            validate_ticket_request(text, wrong, STATS)
    validate_ticket_request("红球全是奇数的，蓝球一定是16。", Candidate(reds=[1, 3, 5, 7, 9, 11], blue=16), STATS)


@pytest.mark.parametrize("text", ["别有连号", "不要3连号", "不要 3 个连号", "避免三连号", "不能出现三连号"])
def test_run_is_consecutive_not_total_pair_count(text):
    with pytest.raises(ValueError):
        validate_ticket_request(text, Candidate(reds=[1, 2, 3, 11, 12, 28], blue=4), STATS)
    validate_ticket_request(text, TRIAL, STATS)
    pairs = Candidate(reds=[1, 2, 11, 12, 31, 32], blue=3)
    validate_ticket_request("不要三连号", pairs, STATS)
    validate_ticket_request("最好别有连号", pairs, STATS)
    validate_ticket_request("最近3期没有连号，这次来一注", pairs, STATS)


@pytest.mark.parametrize(("text", "cold", "large", "reds", "blue"), [
    ("给我一注，取近20期次数最多的6个红球和1个蓝球，同次数取小号。", False, False, [1, 4, 5, 6, 20, 33], 2),
    ("按频次最高的六红一蓝来一注", False, False, [1, 4, 5, 6, 20, 33], 2),
    ("出现最多的６红＋１蓝，并列优先选大号", False, True, [1, 4, 5, 7, 20, 33], 12),
    ("出现次数最少的6个红球和1个蓝球", True, False, [2, 3, 8, 9, 10, 11], 1),
    ("频率最低的6红1蓝，同频取大号", True, True, [27, 28, 29, 30, 31, 32], 16),
])
def test_exact_rank_compares_both_colours_breaks_ties_and_includes_unseen_numbers(text, cold, large, reds, blue):
    assert frequency_order(text) == (cold, large)
    assert frequency_ticket(STATS, cold=cold, large_first=large) == (reds, blue)
    validate_ticket_request(text, Candidate(reds=reds, blue=blue), STATS)
    for wrong in [Candidate(reds=reds, blue=7), Candidate(reds=TRIAL.reds, blue=blue)]:
        with pytest.raises(ValueError):
            validate_ticket_request(text, wrong, STATS)
    assert STATS == sample()


@pytest.mark.parametrize("text", [
    "请分别分析红球和蓝球频次，再选一注", "试试选一注冷门一点的", "不要选次数最多的6红1蓝",
    "来一注，最好是次数最多的6个红球和1个蓝球", "取次数最多的6个红球和次数最少的1个蓝球",
    "这一注里哪个球出现次数最多", "近20期次数最多的6个红球，蓝球随意", "频次最低的红球和蓝球",
    "一注最少6红1蓝", "近20期次数最多的6红1蓝是哪些？", "为什么取频率最高的6红1蓝",
])
def test_no_ranking_for_incomplete_or_qualified_requests(text):
    assert frequency_order(text) is None


@pytest.mark.parametrize("answer", [
    "这注三奇三偶。", "上一注有三个奇数和三个偶数。", "原注有连号。", "上一注没有同尾。",
    "本注红球05和09是连号。", "本注14与18构成同尾。", "这注05和15是同尾。",
])
def test_text_only_followup_rejects_incorrect_claims_about_signed_ticket(answer):
    ctx = replace(context(), question="解释这注的特点", previous=PreviousReply(answer="参考搭配", candidate=TRIAL))
    with pytest.raises(ApiError, match="INVALID_SUGGESTION"):
        check(ctx, answer)
    assert check(ctx, "上一注是四奇两偶，没有连号，05和25是同尾。") is None
    assert check(ctx, "上一注不是三奇三偶。历史样本有连号。") is None


def test_rank_in_followup_uses_same_colour_and_competition_order():
    ctx = replace(context(), sample_size=2, red_counts=tuple(STATS.red_counts), blue_counts=tuple(STATS.blue_counts))
    assert check(ctx, "红球06按次数排第六，蓝球12频次并列排第一。") is None
    with pytest.raises(ApiError, match="INVALID_SUGGESTION"):
        check(ctx, "蓝球12频次排名第二。")
    with pytest.raises(ApiError, match="INVALID_SUGGESTION"):
        check(ctx, "红球06频次排名第二。")


def test_final_card_explanation_survives_history_and_matches_changes_and_batch():
    ctx = replace(context(), sample_size=2, red_counts=tuple(STATS.red_counts), blue_counts=tuple(STATS.blue_counts),
                  previous=PreviousReply(answer="参考搭配", candidate=TRIAL), editing=True)
    changed = Candidate(reds=TRIAL.reds, blue=12)
    reply = explain_picks(ctx, changed)
    assert reply == ("蓝球 07 换成 12，红球不变。本注红球和值 102，跨度 26，奇偶 4:2。"
                     "所选 2 期内，蓝球 12 开出 1 次，按次数从多到少排第 1。")
    validate_answer(reply, STATS)
    edited = Candidate(reds=[5, 9, 14, 18, 25, 32], blue=7)
    reply = explain_picks(ctx, edited)
    assert reply.startswith("红球 31 换成 32，其余号码不变。本注红球和值 103，跨度 27，奇偶 3:3。")
    assert reply.endswith("蓝球 07 开出 0 次，按次数从多到少排第 3。")
    validate_answer(reply, STATS)
    batch = explain_picks(ctx, [TRIAL, changed, edited])
    assert batch == "这 3 注共用到 7 个不同红球、2 个不同蓝球。各注红球和值从 102 到 103。"
    validate_answer(batch, STATS)
