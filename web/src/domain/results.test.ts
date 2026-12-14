import { describe, expect, it } from 'vitest'
import { emptyBook } from './book'
import type { Draw } from './draw'
import { createSheetChecker, sameResult, trackResults } from './results'

const first: Draw = {
  code: '2026142', previousCode: '2026141', date: '2026-12-10',
  resultState: 'verified', resultVersion: 1, resultCheckedAt: '2026-12-11T08:00:00+08:00',
  reds: [1, 3, 5, 15, 21, 22], blue: 8,
}
const corrected: Draw = { ...first, blue: 9, resultVersion: 2, resultCheckedAt: '2026-12-11T00:15:00Z' }
const reviewed: Draw = { ...first, resultState: 'review', resultVersion: undefined, resultCheckedAt: undefined,
  reds: [], blue: null }
const other: Draw = { ...first, code: '2026143', previousCode: first.code, date: '2026-12-13',
  resultCheckedAt: '2026-12-13T21:30:00+08:00' }
const ticket = { reds: [1, 5, 8, 15, 23, 30], blue: 8, id: 'a', origin: 'manual' as const }
const sheet = { ...emptyBook(first.code), picks: [ticket], sourceId: 'visitor', version: 1 }

describe('按期核对与更正', () => {
  it('只重算有更正的期次，重复读取不新增或改动记录', () => {
    const check = createSheetChecker()
    const books = [sheet, { ...sheet, code: other.code }]
    const snapshot = structuredClone(books)
    const before = check(books, [first, other])
    const duplicate = check(structuredClone(books), structuredClone([first, other]))
    expect(duplicate.size).toBe(2)
    expect(duplicate.get(first.code)).toBe(before.get(first.code))
    const after = check(books, [corrected, other])
    expect(after.get(other.code)).toBe(before.get(other.code))
    expect(before.get(first.code)?.hits).toEqual([{ reds: [1, 5, 15], blue: true }])
    expect(after.get(first.code)?.hits).toEqual([{ reds: [1, 5, 15], blue: false }])
    expect(books).toEqual(snapshot)
  })
  it('版本相同但本机来源变化、用户记录更新时分别重算', () => {
    const check = createSheetChecker()
    const old = check([sheet], [first]).get(sheet.code)
    const rebuilt = { ...sheet, sourceId: 'rebuilt', picks: [{ ...ticket, blue: 9 }] }
    const changed = check([rebuilt], [first]).get(sheet.code)
    expect(old?.hits[0].blue).toBe(true)
    expect(changed?.hits[0].blue).toBe(false)
    expect(check([{ ...rebuilt, version: 2, picks: [] }], [first]).size).toBe(0)
  })
  it('旧期草稿、不同期、未核实的结果和没有版本的结果均不参与', () => {
    const check = createSheetChecker()
    const papers = [sheet]
    expect(check(papers, [first]).size).toBe(1)
    expect(check(papers, [reviewed]).size).toBe(0)
    expect(check(papers, [{ ...reviewed, resultState: 'pending' }]).size).toBe(0)
    expect(check(papers, [{ ...first, resultVersion: undefined }]).size).toBe(0)
    expect(check(papers, [other]).size).toBe(0)
    expect(check([{ ...sheet, picks: [] }], [first]).size).toBe(0)
  })
  it('核验期间保留版本底线，拒绝回退、同版本冲突和核验时间倒退', () => {
    const accept = trackResults([corrected], corrected)
    expect(accept([reviewed], null)).toBe(true)
    expect(accept([first], first)).toBe(false)
    expect(accept([{ ...corrected, blue: 10 }], null)).toBe(false)
    expect(accept([{ ...first, resultVersion: 3 }], null)).toBe(false)
    expect(accept([{ ...reviewed, resultState: 'pending' }], null)).toBe(false)
    expect(accept([corrected], corrected)).toBe(true)
    expect(accept([{ ...first, resultVersion: 3, resultCheckedAt: '2026-12-11T09:00:00+08:00' }], null)).toBe(true)
  })
  it('拒绝整批时不提前接受前面的行，等效时区按同一时刻比较', () => {
    const accept = trackResults([first, other], other)
    expect(accept([corrected, { ...other, blue: 16 }], null)).toBe(false)
    expect(accept([first, other], other)).toBe(true)
    expect(sameResult(first, { ...first, resultCheckedAt: '2026-12-11T00:00:00Z' })).toBe(true)
    expect(sameResult(first, { ...first, resultVersion: 2 })).toBe(false)
    expect(sameResult(first, { ...first, resultCheckedAt: '2026-12-11T00:00:01Z' })).toBe(false)
  })
})
