import { describe, expect, it } from 'vitest'
import { buildLines, columns, complete, empty, randomFill, toggleBall } from './chart'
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
    expect(buildLines([a], next, b)).toHaveLength(0)
    expect(buildLines([a, { ...b, ...empty }], next, b)).toHaveLength(0)
    expect(buildLines([a, { ...b, previousCode: null }], next, empty)).toHaveLength(0)
  })
  it('红球未全只画蓝色虚线，满六红才画红色虚线', () => {
    const blue = buildLines([b], next, { reds: [3, 4], blue: 8 })
    expect(blue).toMatchObject([{ color: 'blue', forecast: true, x2: 40.5 }])
    expect(buildLines([b], next, { ...a, blue: null })).toHaveLength(6)
    expect(buildLines([b], next, a).filter(l => l.forecast)).toHaveLength(7)
  })
})

describe('同列选号', () => {
  it('红蓝独立，红球排序且最多六个，蓝球替换或取消', () => {
    const s = toggleBall(toggleBall(empty, 'blue', 8), 'red', 8)
    expect(toggleBall(s, 'red', 2).reds).toEqual([2, 8])
    expect(toggleBall(s, 'red', 8)).toEqual({ reds: [], blue: 8 })
    expect(toggleBall(s, 'blue', 8)).toEqual({ reds: [8], blue: null })
    expect(toggleBall(s, 'blue', 9).blue).toBe(9)
    expect(toggleBall(b, 'red', 9)).toBe(b)
    expect(toggleBall(empty, 'red', 34)).toBe(empty)
    expect(toggleBall(empty, 'blue', 0)).toBe(empty)
  })
  it('补齐保留原球且始终产生合法组合', () => {
    for (let i = 0; i < 50; i++) {
      const pick = randomFill({ reds: [5, 33], blue: 7 })
      expect(complete(pick)).toBe(true)
      expect(pick.blue).toBe(7)
      expect(pick.reds).toEqual(expect.arrayContaining([5, 33]))
      expect(pick.reds.every((n,j) => n > (pick.reds[j-1] ?? 0) && n <= 33)).toBe(true)
    }
  })
})
