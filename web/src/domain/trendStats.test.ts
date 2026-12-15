import { describe, expect, it } from 'vitest'
import { previewHistory } from '../data/preview'
import { countHits } from './chart'
import type { Draw } from './draw'
import { historyMatches, trendStats } from './trendStats'

const a: Draw = {
  code: '2026150', previousCode: null, date: '2026-12-31', resultState: 'verified',
  reds: [1, 11, 12, 16, 17, 33], blue: 16,
}
const b: Draw = {
  ...a, code: '2027001', previousCode: a.code, date: '2027-01-03',
  reds: [2, 11, 16, 22, 23, 33], blue: 2,
}
const c: Draw = {
  ...a, code: '2027002', previousCode: b.code, date: '2027-01-05',
  reds: [1, 3, 5, 7, 9, 13], blue: 2,
}
const ticket = { reds: a.reds, blue: 16 }
const sample: Draw[] = previewHistory.map(row => ({ ...row, resultState: 'verified' }))

describe('I10 本机走势统计', () => {
  it('跨年按前序期号识别紧邻开奖，统计红球边界、连号与重号，按新到旧返回', () => {
    const stats = trendStats([a, b, c])!
    expect(stats).toMatchObject({ verified: 3, skipped: 0, gaps: 0 })
    expect(stats.draws).toMatchObject([
      { code: c.code, sum: 38, odd: 6, even: 0, small: 6, large: 0, zones: [5, 1, 0],
        consecutive: [], repeat: [] },
      { code: b.code, sum: 107, odd: 3, even: 3, small: 3, large: 3, zones: [2, 2, 2],
        consecutive: [22, 23], repeat: [11, 16, 33] },
      { code: a.code, sum: 90, odd: 4, even: 2, small: 4, large: 2, zones: [2, 3, 1],
        consecutive: [11, 12, 16, 17], repeat: null },
    ])
    expect(stats.summary).toEqual({
      minSum: 38, maxSum: 107, averageSum: 235 / 3,
      odd: 13, even: 5, small: 13, large: 5, zones: [9, 6, 3],
      consecutiveDraws: 2, comparableDraws: 2, repeatDraws: 1,
    })
  })

  it('六个连号只计一期开出连号，首期没有可比重号', () => {
    const stats = trendStats([{ ...a, reds: [1, 2, 3, 4, 5, 6] }])!
    expect(stats.draws[0].consecutive).toEqual([1, 2, 3, 4, 5, 6])
    expect(stats.summary).toMatchObject({ consecutiveDraws: 1, comparableDraws: 0, repeatDraws: 0 })
  })

  it('红蓝同号分开，冷热保留同色并列，未出现的遗漏只给下界', () => {
    const stats = trendStats([a, b, c])!
    expect(stats.reds[1]).toEqual({ number: 2, count: 1, lastCode: b.code, omission: 1, exact: true })
    expect(stats.blues[1]).toEqual({ number: 2, count: 2, lastCode: c.code, omission: 0, exact: true })
    expect(stats.blues[15]).toMatchObject({ number: 16, lastCode: a.code, omission: 2, exact: true })
    expect(stats.reds[24]).toEqual({ number: 25, count: 0, lastCode: null, omission: 3, exact: false })
    expect(stats.redHeat.hot).toEqual([1, 11, 16, 33])
    expect(stats.redHeat.cold).toContain(25)
    expect(stats.blueHeat).toEqual({ hot: [2], cold: [1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], equal: false })
  })

  it('同一颜色全部等频时不制造冷热区别', () => {
    const even = { hot: [], cold: [], equal: true }
    const reds = sample.slice(0, 11).map((draw, i) => ({
      ...draw, reds: Array.from({ length: 6 }, (_, j) => (6 * i + j) % 33 + 1).sort((x, y) => x - y),
    }))
    expect(trendStats(reds)!.redHeat).toEqual(even)
    expect(trendStats(sample.slice(0, 16).map((row, i) => ({ ...row, blue: i + 1 })))!.blueHeat).toEqual(even)
  })

  it.each([{ gapBefore: true }, { previousCode: null }, { previousCode: '2026149' }])(
    '缺口 %j 前的结果仍计次数，遗漏与紧邻重号不能跨过缺口', change => {
      const stats = trendStats([a, { ...b, ...change }, c])!
      expect(stats).toMatchObject({ verified: 3, skipped: 0, gaps: 1 })
      expect(stats.reds[16]).toMatchObject({ count: 1, lastCode: a.code, omission: 2, exact: false })
      expect(stats.reds[10]).toMatchObject({ count: 2, lastCode: b.code, omission: 1, exact: true })
      expect(stats.draws.map(draw => draw.repeat)).toEqual([[], null, null])
      expect(stats.summary).toMatchObject({ comparableDraws: 1, repeatDraws: 0 })
    })

  it.each<Partial<Draw>>([
    { resultState: 'pending' }, { resultState: 'review' }, { resultState: undefined },
    { blue: 17 }, { blue: null }, { reds: [1, 2, 3, 4, 5, 5] }, { reds: [1, 3, 2, 4, 5, 6] },
  ])('排除未核实或非法开奖 %j，未公布的期尾不能断言当前遗漏', change => {
    const skipped = { ...b, ...change }
    const stats = trendStats([a, skipped, c])!
    expect(stats).toMatchObject({ verified: 2, skipped: 1, gaps: 0 })
    expect(stats.reds[10]).toMatchObject({ count: 1, lastCode: a.code, omission: 1, exact: false })
    expect(stats.draws.map(draw => draw.repeat)).toEqual([null, null])
    expect(stats.summary?.comparableDraws).toBe(0)
    const tail = trendStats([a, skipped])!
    expect([...tail.reds, ...tail.blues].every(ball => ball.omission === null && !ball.exact)).toBe(true)
    const empty = trendStats([skipped])!
    expect(empty).toMatchObject({ verified: 0, skipped: 1, summary: null, draws: [] })
    expect(historyMatches(empty, ticket)).toBeNull()
  })

  it('样本不足时不补期，不接收空范围、逆序、重复期号或超过一百期', () => {
    expect(trendStats([])).toBeNull()
    expect(trendStats([a, { ...b, code: '' }])).toBeNull()
    expect(trendStats([{ ...a, date: '' }])).toBeNull()
    expect(trendStats([b, a])).toBeNull()
    expect(trendStats([a, b, { ...c, code: a.code }])).toBeNull()
    expect(trendStats([...sample, a])).toBeNull()
    const stats = trendStats(sample)!
    expect(stats.verified).toBe(100)
    expect(stats.summary?.comparableDraws).toBe(99)
    expect([...stats.reds, ...stats.blues].map(ball => ball.count)).toEqual(countHits(sample).counts)
    expect(stats.summary!.zones.reduce((total, n) => total + n, 0)).toBe(600)
  })

  it('近十期固定样本逐球核实频次和遗漏，含 08 与蓝球 09', () => {
    const stats = trendStats(sample.slice(-11, -1))!
    expect(stats.reds[1]).toMatchObject({ count: 5, omission: 2, lastCode: '2026139' })
    expect(stats.reds[7]).toMatchObject({ count: 1, omission: 2, lastCode: '2026139' })
    expect(stats.blues[8]).toMatchObject({ count: 1, omission: 9, lastCode: '2026132' })
  })
})

describe('I10 历史同色重合', () => {
  it('保留所有整注同号期次，跳过核实中的同号记录，不修改原始数据和号码顺序', () => {
    const last = { ...c, ...ticket }
    const input = Object.freeze([a, { ...b, ...ticket, resultState: 'review' as const }, last])
    const pick = { reds: Object.freeze([33, 17, 16, 12, 11, 1]), blue: 16 }
    const stats = trendStats(input)!
    const matches = historyMatches(stats, pick)!
    expect(matches.rows.map(row => row.draw.code)).toEqual([c.code, a.code])
    expect(matches.exact).toEqual(matches.best)
    expect(matches.exact).toHaveLength(2)
    expect(matches.maxHits).toBe(7)
    expect(pick.reds[0]).toBe(33)
    expect(stats.draws[0].reds).not.toBe(last.reds)
  })

  it('红球相同三颗与两红一蓝并列，红蓝异色同号不相抵', () => {
    const matches = historyMatches(trendStats([a, b, c])!, { reds: [1, 11, 12, 22, 25, 30], blue: 2 })!
    expect(matches.rows).toMatchObject([
      { reds: [1], blue: true, hits: 2 }, { reds: [11, 22], blue: true, hits: 3 },
      { reds: [1, 11, 12], blue: false, hits: 3 },
    ])
    expect(matches.best.map(row => row.draw.code)).toEqual([b.code, a.code])
    expect(matches.exact).toEqual([])
    expect(matches.maxHits).toBe(3)
  })

  it('没有同色重合时最大为零，六红相同蓝球不同不能算整注相同', () => {
    const stats = trendStats([a, b])!
    const none = historyMatches(stats, { reds: [3, 4, 5, 6, 7, 8], blue: 1 })!
    expect(none.maxHits).toBe(0)
    expect(none.best).toEqual(none.rows)
    const partial = historyMatches(stats, { ...ticket, blue: 1 })!
    expect(partial.maxHits).toBe(6)
    expect(partial.exact).toEqual([])
  })

  it.each([{ ...ticket, blue: 0 }, { ...ticket, reds: [1] }, { ...ticket, reds: [1, 1, 3, 4, 5, 6] }])(
    '不核对不完整、越界或重复号码 %j', invalid => {
      expect(historyMatches(trendStats([a])!, invalid)).toBeNull()
    })
})
