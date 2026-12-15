import { describe, expect, it } from 'vitest'
import type { Draw } from './draw'
import { trendStats } from './trendStats'
import { bounds, trendAnswer } from './trendSummary'

const a: Draw = {
  code: '2026001', date: '2026-01-01', previousCode: null, resultState: 'verified',
  reds: [1, 2, 3, 4, 5, 6], blue: 16,
}
const b: Draw = {
  ...a, code: '2026002', date: '2026-01-02', previousCode: a.code,
  reds: [7, 8, 9, 10, 11, 12], blue: 1,
}
const rows = [a, b]
const sample = trendStats(rows)!
const ticket = { reds: a.reds, blue: 16 }

describe('本机答复与统计口径一致', () => {
  it('只在已经核实的样本中确认 6+1，蓝球不同不能全中', () => {
    expect(trendAnswer({ kind: 'overlap', rows, ticket }, sample)).toContain('1 期完全相同（6 红 + 1 蓝），最近一次是 2026001')
    expect(trendAnswer({ kind: 'overlap', rows, ticket: { ...ticket, blue: 1 } }, sample))
      .toContain('最多重合 6 球，2026001 期重合 6 红、0 蓝')
  })

  it('同色全不相交、并列最多时分别说明', () => {
    expect(trendAnswer({ kind: 'overlap', rows, ticket: { reds: [13, 14, 15, 16, 17, 18], blue: 2 } }, sample))
      .toContain('没有同色重合')
    expect(trendAnswer({ kind: 'overlap', rows, ticket: { reds: [1, 2, 3, 7, 8, 9], blue: 2 } }, sample))
      .toContain('最多重合 3 球（共 2 期），2026002')
  })

  it('解释只见下限、末期未知和样本空缺，避免误报为未出现', () => {
    const ball = { color: 'blue', number: 16 } as const
    const query = { kind: 'omission', rows, ball } as const
    const interrupted = trendStats([a, { ...b, gapBefore: true }])!
    expect(bounds(interrupted)).toContain('1 处断档')
    expect(trendAnswer(query, interrupted)).toContain('至少 1 期')
    expect(trendAnswer(query, interrupted)).toContain('2026001')
    const pending = { ...b, resultState: 'pending' } as const
    expect(trendAnswer(query, trendStats([a, pending])!)).toContain('未知')
    expect(bounds(trendStats([a, pending])!)).toContain('跳过 1 期')
    expect(trendAnswer({ kind: 'overlap', rows, ticket }, trendStats([pending])!)).toContain('没有可用的已核实开奖')
  })

  it('逐期展示最新一条可查的记录，在同一样本里按红球汇总', () => {
    expect(trendAnswer({ kind: 'draws', rows }, sample)).toContain('2026002 期（2026-01-02）')
    const answer = trendAnswer({ kind: 'shape', rows }, sample)
    expect(answer).toContain('红球和值 21–57，平均 39.00')
    expect(answer).toContain('三区比 11∶1∶0')
    expect(answer).toContain('1 对可比较的相邻期中，0 对出现重号')
    expect(trendAnswer({ kind: 'shape', rows, metric: 'consecutive' }, sample)).toContain('2 期出现连号')
  })
})
