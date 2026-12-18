import { describe, expect, it } from 'vitest'
import { previewHistory } from '../data/preview'
import { countHits } from './chart'
import type { Draw } from './draw'
import { frequencyRank, rankedTicket, ticketFacts } from './ticketFacts'
import { trendStats } from './trendStats'

describe('AI03 按实际号码核算单注', () => {
  it('实测第 32 次是四奇两偶，蓝球不参与红球形态', () => {
    expect(ticketFacts({ reds: [5, 9, 14, 18, 25, 31], blue: 7 })).toEqual({
      odd: 4, small: 3, zones: [2, 2, 2], sum: 102, span: 26, runs: [], tails: [[5, 25]],
    })
  })

  it('实测第 15 次的 22 和 27 不是连号，第 49 次没有同尾', () => {
    expect(ticketFacts({ reds: [9, 13, 18, 22, 27, 32], blue: 8 })).toMatchObject({
      sum: 121, runs: [], tails: [[22, 32]],
    })
    expect(ticketFacts({ reds: [3, 9, 14, 18, 25, 31], blue: 7 }).tails).toEqual([])
  })

  it('跨区边界的连续段各取一次，保留原输入顺序', () => {
    const reds = Object.freeze([23, 17, 12, 11, 22, 16])
    expect(ticketFacts({ reds, blue: 1 })).toEqual({
      sum: 101, odd: 3, small: 3, zones: [1, 4, 1], span: 12, runs: [[11, 12], [16, 17], [22, 23]],
      tails: [[12, 22]],
    })
    expect(reds).toEqual([23, 17, 12, 11, 22, 16])
  })

  it('六连号不拆对，同尾按完整组显示并包含 0 尾', () => {
    expect(ticketFacts({ reds: [28, 29, 30, 31, 32, 33], blue: 1 })).toMatchObject({
      runs: [[28, 29, 30, 31, 32, 33]], zones: [0, 0, 6], span: 5, small: 0,
    })
    expect(ticketFacts({ reds: [1, 10, 11, 20, 21, 31], blue: 1 })).toMatchObject({
      runs: [[10, 11], [20, 21]], tails: [[1, 11, 21, 31], [10, 20]],
    })
  })

  it('与独立的历史逐期统计核对', () => {
    const rows: Draw[] = previewHistory.map(draw => ({ ...draw, resultState: 'verified' }))
    const stats = trendStats(rows)!
    expect(stats.verified).toBeGreaterThan(0)
    for (const draw of stats.draws) {
      const { sum, odd, small, zones, consecutive, reds } = draw
      const facts = ticketFacts(draw)
      expect(facts).toMatchObject({ sum, odd, small, zones, span: Math.max(...reds) - Math.min(...reds) })
      expect(facts.runs.flat()).toEqual(consecutive)
      expect(facts.tails.flat().sort((a, b) => a - b)).toEqual(
        reds.filter(n => reds.some(m => m !== n && Math.abs(m - n) % 10 === 0)))
    }
  })

  it('残缺、重复或越界的号码不能生成形态说明', () => {
    expect(() => ticketFacts({ reds: [1, 2, 3, 4, 5], blue: 1 })).toThrow()
    expect(() => ticketFacts({ reds: [1, 2, 3, 4, 5, 5], blue: 1 })).toThrow()
    expect(() => ticketFacts({ reds: [1, 2, 3, 4, 5, 6], blue: 17 })).toThrow()
  })
})

describe('AI03 频次排名和按排名取号', () => {
  const sample = {
    red_counts: Object.freeze([4, 5, 2, 2, 4, 3, 4, 1, 6, 10, 2, 2, 4, 4, 4, 4, 3, 3, 3, 3, 6, 5, 1, 1, 3, 3, 5, 2, 3, 6, 2, 7, 3]),
    blue_counts: Object.freeze([1, 2, 1, 0, 2, 0, 0, 4, 0, 2, 2, 3, 1, 1, 1, 0]),
  }

  it('实测第 33 次按频次取前六红和首蓝，同频取号不改变并列名次', () => {
    expect(rankedTicket(sample, 'hot', 'small')).toEqual({ reds: [2, 9, 10, 21, 30, 32], blue: 8 })
    expect(rankedTicket(sample, 'hot', 'large')).toEqual({ reds: [9, 10, 21, 27, 30, 32], blue: 8 })
    expect(frequencyRank(sample.red_counts).slice(2, 8).map(b => b.rank)).toEqual([3, 3, 3, 6, 6, 6])
    expect(frequencyRank(sample.red_counts).find(b => b.number === 8)).toEqual({ number: 8, count: 1, rank: 31 })
  })

  it('冷号包含零次，红蓝独立排序，截断后红球按球号升序交付', () => {
    expect(rankedTicket(sample, 'cold', 'small')).toEqual({ reds: [3, 4, 8, 11, 23, 24], blue: 4 })
    expect(rankedTicket(sample, 'cold', 'large')).toEqual({ reds: [8, 12, 23, 24, 28, 31], blue: 16 })
    expect(frequencyRank([0, 3, 0], 'cold', 'large')).toEqual([
      { number: 3, count: 0, rank: 1 }, { number: 1, count: 0, rank: 1 }, { number: 2, count: 3, rank: 3 },
    ])
    expect(frequencyRank([4, 4, 4]).map(ball => ball.rank)).toEqual([1, 1, 1])
  })

  it('逐球独立复算样本中的次数和竞争排名', () => {
    const { counts } = countHits(previewHistory)
    for (const color of [counts.slice(0, 33), counts.slice(33)]) {
      for (const direction of ['hot', 'cold'] as const) {
        for (const ball of frequencyRank(color, direction)) {
          const count = color[ball.number - 1]
          expect(ball.count).toBe(count)
          expect(ball.rank).toBe(1 + color.filter(c => direction === 'hot' ? c > count : c < count).length)
        }
      }
    }
  })

  it('不允许负数、非整数、缺项或错误的红蓝分组', () => {
    for (const count of [-1, NaN, Infinity, 0.1]) expect(() => frequencyRank([count])).toThrow()
    expect(() => rankedTicket({ ...sample, red_counts: [] }, 'hot', 'small')).toThrow()
    expect(() => rankedTicket({ ...sample, blue_counts: sample.red_counts }, 'hot', 'small')).toThrow()
  })
})
