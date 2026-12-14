import { describe, expect, it } from 'vitest'
import { previewHistory, previewNext } from '../data/preview'
import { createPreviewClock, events } from '../../../fixtures/preview-clock'
import { checkSheet, containsTicket, parseSample, ticketIndex, ticketKey, toTicket } from './tickets'

const draw = previewHistory.at(-1)!
const first = { reds: [1, 5, 8, 15, 23, 30], blue: 8 }
const other = { ...first, blue: 9 }
const sheet = { code: draw.code, picks: [first, other] }
const reversed = { ...first, reds: [...first.reds].reverse() }

describe('号码单', () => {
  it('A06 同期忽略红球顺序，蓝球和期号分别参与判断', () => {
    const single = { code: draw.code, picks: [reversed] }
    expect(containsTicket(single, draw.code, first)).toBe(true)
    expect(containsTicket(single, draw.code, other)).toBe(false)
    expect(containsTicket(single, previewNext.code, first)).toBe(false)
    expect(ticketKey(reversed)).toBe(ticketKey(first))
    expect(ticketKey(other)).not.toBe(ticketKey(first))
    expect(ticketIndex(single, draw.code, other)).toBe(-1)
    expect(ticketIndex(single, previewNext.code, first)).toBe(-1)
    expect(ticketIndex(sheet, draw.code, other)).toBe(1)
    expect(ticketIndex(sheet, draw.code, reversed)).toBe(0)
    expect(toTicket(reversed)).toEqual(first)
    expect(reversed.reds[0]).toBe(30)
  })
  it('只定位第一条有效匹配，红蓝互换后不再重复', () => {
    const swapped = { reds: [1, 5, 9, 15, 23, 30], blue: 8 }
    expect(ticketKey(swapped)).not.toBe(ticketKey(other))
    expect(ticketIndex(sheet, draw.code, swapped)).toBe(-1)
    const rows = { ...sheet, picks: [{ reds: [], blue: 8 }, reversed, first] }
    expect(ticketIndex(rows, draw.code, first)).toBe(1)
    expect(ticketIndex(rows, draw.code, { reds: [], blue: 8 })).toBe(-1)
  })
  it('拒绝不完整、重复或非法球号', () => {
    for (const pick of [
      { ...first, blue: null }, { ...first, blue: 17 }, { ...first, blue: 0 },
      { ...first, blue: 1.2 }, { ...first, reds: [1,2,3,4,5,5] },
      { ...first, reds: [0,1,2,3,4,5] }, { ...first, reds: [2,3,4,5,6,34] },
      { ...first, reds: [1,2,3,4,5] }, { ...first, reds: [1,2,3,4,5,NaN] },
    ]) {
      expect(toTicket(pick)).toBeNull()
      expect(ticketKey(pick)).toBeNull()
      expect(ticketIndex(sheet, draw.code, pick)).toBe(-1)
    }
  })
  it('A12 逐注分色核对，红 08 不能因蓝 08 开出而计入', () => {
    expect(draw.code).toBe('2026142')
    expect(checkSheet(sheet, draw)).toEqual([
      { reds: [1, 5, 15], blue: true }, { reds: [1, 5, 15], blue: false },
    ])
  })
  it('缺结果、错期、非法结果与不完整选注均不生成核对记录', () => {
    expect(checkSheet(sheet, { ...draw, code: previewNext.code })).toBeNull()
    expect(checkSheet(sheet, { ...draw, blue: null })).toBeNull()
    expect(checkSheet(sheet, { ...draw, reds: [1, 1, 5, 8, 9, 10] })).toBeNull()
    expect(checkSheet({ ...sheet, picks: [{ reds: [], blue: 8 }] }, draw)).toBeNull()
    expect(checkSheet({ ...sheet, picks: [] }, draw)).toEqual([])
  })
  it('公布前等待，公布后核对，更正只改变命中结果', () => {
    const clock = createPreviewClock(events.cutoff)
    const read = () => checkSheet(sheet, clock.snapshot().history.at(-1)!)
    const before = structuredClone(sheet)
    expect(read()).toBeNull()
    clock.set(events.delayedPublication)
    const result = read()
    expect(result).toEqual(checkSheet(sheet, draw))
    clock.set(events.correction)
    expect(read()).not.toEqual(result)
    expect(sheet).toEqual(before)
  })
  it('同时支持命中全部与没有命中', () => {
    const picks = [{ reds: draw.reds, blue: 8 }, { reds: [2,4,6,7,8,9], blue: 16 }]
    expect(checkSheet({ ...sheet, picks }, draw)).toEqual([
      { reds: draw.reds, blue: true }, { reds: [], blue: false },
    ])
  })
  it('接受常见输入格式并拒绝重复、缺失或混入非号码内容', () => {
    expect(parseSample('１，５，８，１５，２３，３０ ＋ ０８')).toEqual(first)
    expect(parseSample('30 23 15 08 05 01 08')).toEqual(first)
    for (const text of ['1 2 3 4 5 6', '1+2 3 4 5 6 7', '1 2 3 4 5 5 + 08', '1 2 3 4 5 6 + 17', '1 2 3 4 5 6 -8']) {
      expect(parseSample(text)).toBeNull()
    }
  })
})
