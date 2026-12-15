import { describe, expect, it } from 'vitest'
import type { Draw } from './draw'
import { createHistory } from './picker'
import { compareStrategies, placementRules } from './strategyComparison'

const a = { reds: [1, 2, 3, 11, 12, 33], blue: 1 }
const b = { reds: [1, 2, 4, 8, 12, 23], blue: 2 }
const c = { reds: [4, 5, 6, 7, 8, 9], blue: 1 }
const first: Draw = { ...a, code: '2026140', previousCode: null, resultState: 'verified', date: '2026-12-06' }
const pending: Draw = { ...first, ...b, code: '2026141', previousCode: first.code, resultState: 'pending', date: '2026-12-08' }

describe('策略比较', () => {
  it('独立计算红蓝覆盖、三对同色重合、奇偶和值及三区', () => {
    const result = compareStrategies([a, b, c], [], [])
    expect(result).toMatchObject({ reds: 13, blues: 2, saved: 0 })
    expect(result.rows[0]).toMatchObject({ odd: 4, sum: 62, zones: [4, 1, 1], redCount: null, blueCount: null })
    expect(result.rows[0].closest).toBeUndefined()
    expect(result.pairs).toEqual([
      { first: 1, second: 2, reds: 3, blue: 0, total: 3 },
      { first: 1, second: 3, reds: 0, blue: 1, total: 1 },
      { first: 2, second: 3, reds: 2, blue: 0, total: 2 },
    ])
  })

  it('样本剔除待开奖，按同色总数选最近的已存注，修改号码单不改变旧比较', () => {
    const saved = [c, a]
    const result = compareStrategies([b], saved, [first, pending])
    saved.pop()
    expect(result).toMatchObject({ saved: 2, skipped: 1, pairs: [], rows: [{
      redCount: 3, blueCount: 0, closest: { index: 2, reds: 3, blue: 0, total: 3 },
    }] })
    expect(compareStrategies([a], [b, b], [pending]).rows[0].closest.index).toBe(1)
  })

  it('上图保留新旧两套手动限制，不复用早先试选的非锁定号码', () => {
    const old = { ...createHistory(b).present, locked: { reds: [1], blue: null }, excluded: { reds: [7], blues: [8] } }
    const now = { ...createHistory(a).present, locked: { reds: [2], blue: 1 }, excluded: { reds: [4], blues: [8] } }
    expect(placementRules(a, old, now)).toEqual({
      origin: 'ai', pick: a, locked: { reds: [1, 2], blue: 1 }, excluded: { reds: [4, 7], blues: [8] },
    })
    expect(old.locked.reds).toEqual([1])
    expect(placementRules(c, old, now)).toBeNull()
    expect(placementRules(b, old, now)).toBeNull()
    expect(placementRules(a, { ...old, locked: { reds: [], blue: 2 } }, now)).toBeNull()
  })
})
