import { describe, expect, it } from 'vitest'
import type { Draw } from './draw'
import { createHistory, type Draft } from './picker'
import type { Preference } from './preferences'
import { strategyPicks, type StrategyInput, type StrategyKind } from './strategyPicks'
import { ticketKey, toTicket } from './tickets'

const empty = createHistory().present
const sample = { reds: [1, 2, 3, 4, 5, 6], blue: 16 }
const draws: Draw[] = [
  { ...sample, code: '2026101', date: '2026-08-04', resultState: 'verified', previousCode: null },
  { ...sample, code: '2026102', date: '2026-08-06', resultState: 'verified', previousCode: '2026101' },
  { reds: [7, 8, 9, 10, 11, 12], blue: 9, code: '2026103', date: '2026-08-09',
    resultState: 'review', previousCode: '2026102' },
]
const base: StrategyInput = {
  draft: empty, history: draws, saved: [], preferences: [], once: [],
  keepPick: true, kinds: ['balanced', 'hot', 'spread'], variant: 0,
}
const rule = (choice: Preference['choice'], num: number, color: Preference['color'] = 'red'): Preference =>
  ({ choice, num, color })
function batch(input: Partial<StrategyInput> = {}) {
  const result = strategyPicks({ ...base, ...input })
  if (typeof result === 'string') throw new Error(result)
  return result
}

describe('按不同策略生成与比较候选', () => {
  it('均衡满足奇偶与三区，热号按已核实频次，分散避开已存和本批同色号码', () => {
    const saved = { reds: [7, 8, 9, 10, 11, 12], blue: 10 }
    const result = batch({ saved: [saved], kinds: ['spread', 'balanced', 'hot'] })
    expect(result.verified).toBe(2)
    expect(result.picks.map(p => p.kind)).toEqual(['spread', 'balanced', 'hot'])
    const [spread, balanced, hot] = result.picks.map(p => p.ticket)
    expect(hot).toEqual(sample)
    expect(balanced.reds.filter(n => n % 2)).toHaveLength(3)
    for (let i = 0; i < 3; i++) expect(balanced.reds.filter(n => Math.floor((n - 1) / 11) === i)).toHaveLength(2)
    for (const other of [saved, hot, balanced]) {
      expect(spread.blue).not.toEqual(other.blue)
      expect(spread.reds.some(n => other.reds.includes(n))).toBe(false)
    }
  })

  it.each<StrategyKind>(['hot', 'spread', 'balanced'])('同策略 %s 生成三注互异合法号码且避开已存', kind => {
    const result = batch({ kinds: [kind, kind, kind], saved: [sample] })
    const tickets = result.picks.map(p => p.ticket)
    expect(tickets).toHaveLength(3)
    expect(tickets.map(toTicket)).toEqual(tickets)
    expect(new Set([...tickets, sample].map(ticketKey)).size).toBe(4)
  })

  it('轮换同分号码可重现，历史与已有输入不改变', () => {
    const before = structuredClone(base)
    const a = batch(), b = batch({ variant: 1 })
    expect(batch()).toEqual(a)
    expect(b.picks[0].ticket).not.toEqual(a.picks[0].ticket)
    expect(base).toEqual(before)
  })

  it('再来一组会优先避开上一批，包括没有并列热号时', () => {
    const previous = batch().picks.map(p => p.ticket)
    const next = batch({ previous, variant: 1 })
    const keys = previous.map(ticketKey)
    expect(next.picks).toHaveLength(3)
    for (const { ticket } of next.picks) expect(keys).not.toContain(ticketKey(ticket))
  })

  it('无替代时说明重复，上一批中已存的组合仍不能使用', () => {
    const draft = createHistory(sample).present
    const settings = { draft, previous: [sample] }
    const result = batch(settings)
    expect(result.picks.map(p => p.ticket)).toEqual([sample])
    expect(result.notes.join('')).toContain('与上一批完全相同')
    expect(strategyPicks({ ...base, ...settings, saved: [sample] })).toContain('没有更多')
  })

  it('无可用开奖时不虚构热号，混合请求保留其余策略', () => {
    const history = draws.slice(-1)
    const result = batch({ history })
    expect(result.verified).toBe(0)
    expect(result.picks.map(p => p.kind)).toEqual(['balanced', 'spread'])
    expect(result.notes.join('')).toContain('没有已核实')
    expect(strategyPicks({ ...base, kinds: ['hot'], history: [] })).toContain('没有已核实')
  })

  it('均衡优先满足可行的奇偶与分区配额，受限时提示近似', () => {
    const draft = createHistory({ reds: [1, 3, 12, 14, 24], blue: 8 }).present
    expect(batch({ draft }).picks[0].ticket.reds.some(n => n >= 23 && n % 2 === 1)).toBe(true)
    const result = batch({ draft: createHistory(sample).present })
    expect(result.picks).toEqual([{ kind: 'balanced', ticket: sample }])
    expect(result.notes.join('')).toContain('尽量接近')
    expect(result.notes.join('')).toContain('重复')
    expect(strategyPicks({ ...base, draft: createHistory(sample).present, saved: [sample] })).toContain('没有更多')
  })

  it.each<StrategyKind>(['balanced', 'spread', 'hot'])('小候选池 %s 遍历到仅剩的合法组合，不重试碰运气', kind => {
    const draft: Draft = {
      ...empty, excluded: {
        reds: Array.from({ length: 26 }, (_, i) => i + 8),
        blues: Array.from({ length: 14 }, (_, i) => i + 1),
      },
    }
    const all = [1, 2, 3, 4, 5, 6, 7]
    const tickets = all.flatMap(omit => [15, 16].map(blue => ({ reds: all.filter(n => n !== omit), blue })))
    for (const last of tickets) {
      const result = batch({ kinds: [kind], draft, saved: tickets.filter(t => t !== last) })
      expect(result.picks).toEqual([{ kind, ticket: last }])
    }
  })
})

describe('手动约束、本次条件与长期偏好', () => {
  const locked = { reds: [8], blue: 5 }
  const draft: Draft = {
    ...empty, locked, pick: { reds: [8, 16], blue: 5 }, excluded: { reds: [1], blues: [4] },
  }

  it('所有策略遵守手动条件，锁定与长期排除、蓝球保留冲突必须确认', () => {
    const conflicts = [rule('exclude', 8), rule('keep', 6, 'blue')]
    const preferences = [...conflicts, rule('keep', 1), rule('keep', 23), rule('like', 33)]
    const result = batch({ draft, preferences })
    expect(result.rules).toEqual(draft)
    expect(result.conflicts).toEqual(conflicts)
    expect(result.skipped).toEqual(expect.arrayContaining([...conflicts, rule('keep', 1)]))
    expect(result.applied).toEqual([rule('keep', 23), rule('like', 33)])
    for (const { ticket } of result.picks) {
      expect(ticket.reds).toEqual(expect.arrayContaining([8, 16, 23, 33]))
      expect(ticket.reds).not.toContain(1)
      expect(ticket.blue).toBe(5)
    }
  })

  it('锁定与长期保留合计超过六红时提示，软偏好不会单独触发冲突', () => {
    const preferences = sample.reds.map(n => rule('keep', n))
    const manual = { ...empty, pick: locked, locked }
    const result = batch({ draft: manual, preferences })
    expect(result.conflicts).toEqual([rule('keep', 6)])
    expect(result.picks[0].ticket.reds).toEqual([1, 2, 3, 4, 5, 8])
    expect(batch({ draft, preferences: [rule('like', 1), rule('like', 6, 'blue')] }).conflicts).toEqual([])
  })

  it('本次覆盖优先于长期偏好，未选保留手选时可换未锁定的球，规则不固化', () => {
    const once = [rule('exclude', 16), rule('like', 22), rule('keep', 30)]
    const preferences = [rule('keep', 16), rule('exclude', 22), rule('exclude', 30)]
    const result = batch({ draft, once, preferences, keepPick: false })
    expect(result.conflicts).toEqual([])
    expect(result.skipped).toEqual(preferences)
    expect(result.rules).toEqual(draft)
    for (const { ticket } of result.picks) {
      expect(ticket.reds).toEqual(expect.arrayContaining([8, 22, 30]))
      expect(ticket.reds).not.toContain(16)
      expect(ticket.blue).toBe(5)
    }
    expect(batch({ draft, preferences }).applied).toEqual(preferences)
  })

  it('本次喜欢受限可跳过，明确保留与排除无法满足时先提示修改', () => {
    expect(batch({ draft, once: [rule('like', 1)] }).notes.join('')).toContain('跳过')
    for (const item of [rule('keep', 1), rule('exclude', 16), rule('exclude', 8), rule('keep', 7, 'blue')]) {
      expect(strategyPicks({ ...base, draft, once: [item] })).toContain('冲突')
    }
  })

  it('空策略、超过三注、无效草稿和同色重复要求不会生成号码', () => {
    expect(strategyPicks({ ...base, kinds: [] })).toEqual(expect.any(String))
    expect(strategyPicks({ ...base, kinds: [...base.kinds, 'hot'] })).toEqual(expect.any(String))
    expect(strategyPicks({ ...base, draft: { ...empty, locked } })).toEqual(expect.any(String))
    for (const key of ['once', 'preferences']) {
      expect(strategyPicks({ ...base, [key]: [rule('keep', 1), rule('exclude', 1)] })).toContain('一种偏好')
    }
  })
})
