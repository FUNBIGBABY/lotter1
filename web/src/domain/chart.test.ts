import { describe, expect, it } from 'vitest'
import { buildLines, columns, countHits, empty } from './chart'
import type { Draw } from './draw'

const a: Draw = { code: '2026150', date: '2026-12-31', previousCode: null, reds: [1, 4, 10, 17, 21, 33], blue: 16 }
const b: Draw = { ...a, code: '2027001', date: '2027-01-03', previousCode: a.code, reds: [2, 3, 8, 20, 30, 32], blue: 1 }
const next: Draw = { ...b, code: '2027002', date: '2027-01-05', previousCode: b.code, ...empty }

describe('49 列走势', () => {
  it('无重叠，分色同号分别占列', () => {
    expect(columns).toHaveLength(49)
    expect(columns[7].id).toBe('red-8')
    expect(columns[40].id).toBe('blue-8')
  })
  it('按六个红球升序和蓝球列跨年连线', () => {
    const lines = buildLines([a, b], next, empty)
    expect(lines.map(l => [l.x1, l.x2])).toEqual([
      [0.5,1.5], [3.5,2.5], [9.5,7.5], [16.5,19.5], [20.5,29.5], [32.5,31.5], [48.5,33.5],
    ])
    expect(lines.every(l => !l.forecast)).toBe(true)
  })
  it('缺期、待开奖、截断范围都不跨期连线', () => {
    expect(buildLines([a, b], null, a)).toHaveLength(7)
    expect(buildLines([b], { ...next, gapBefore: true }, a)).toHaveLength(0)
    expect(buildLines([a], next, b)).toHaveLength(0)
    expect(buildLines([a, { ...b, ...empty }], next, b)).toHaveLength(0)
    expect(buildLines([a, { ...b, previousCode: null }], next, empty)).toHaveLength(0)
  })
  it('逐列计数，缺口之后的独立结果也计入，核验中、待开奖与异常结果都排除', () => {
    const { verified, counts } = countHits([a, { ...b, gapBefore: true, blue: 16 },
      { ...b, resultState: 'review' }, { ...a, resultState: 'pending' }, next, { ...a, blue: 0 }])
    expect(verified).toBe(2)
    expect(counts).toHaveLength(49)
    expect(counts.reduce((sum, value) => sum + value)).toBe(14)
    expect([counts[0], counts[32], counts[33], counts[48]]).toEqual([1, 1, 0, 2])
  })
  it('红球未全只画蓝色虚线，满六红才画红色虚线', () => {
    const blue = buildLines([b], next, { reds: [3, 4], blue: 8 })
    expect(blue).toMatchObject([{ color: 'blue', forecast: true, x2: 40.5 }])
    expect(buildLines([b], next, { ...a, blue: null })).toHaveLength(6)
    expect(buildLines([b], next, a).filter(l => l.forecast)).toHaveLength(7)
  })
})
