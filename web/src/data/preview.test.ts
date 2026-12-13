import { describe, expect, it } from 'vitest'
import { canConnect, hasResult } from '../domain/draw'
import { previewHistory, previewNext } from './preview'
import { createPreviewClock, events, missingIssue, resultsWithRetry } from '../../../fixtures/preview-clock'
import scenarios from '../../../fixtures/scenarios.json'

describe('固定预览数据', () => {
  it('保留足够的有效历史和相邻关系，下一期不带答案', () => {
    expect(previewHistory.length).toBeGreaterThanOrEqual(100)
    expect(new Set(previewHistory.map(row => row.code)).size).toBe(previewHistory.length)
    for (const [index, row] of previewHistory.entries()) {
      expect(hasResult(row)).toBe(true)
      expect([0, 2, 4]).toContain(new Date(row.date).getUTCDay())
      if (index > 0) {
        const previous = previewHistory[index - 1]
        expect(canConnect(previous, row)).toBe(true)
        expect(previous.date < row.date).toBe(true)
      }
    }
    expect(previewNext).toMatchObject({ code: '2026143', previousCode: '2026142', reds: [], blue: null })
    expect(hasResult(previewNext)).toBe(false)
  })

  it('保留 A12 核对样本，红蓝同号分开计算', () => {
    const result = previewHistory[previewHistory.length - 1]
    expect(result).toMatchObject({ code: '2026142', reds: [1, 3, 5, 15, 21, 22], blue: 8 })
    expect(scenarios.a12Pick.reds.filter(n => result.reds.includes(n))).toEqual([1, 5, 15])
    expect(scenarios.a12Pick.blue).toBe(result.blue)
  })

  it('无效结果、间隔缺期或未开奖时不能连线', () => {
    const [previous, result] = previewHistory.slice(-2)
    for (const values of Object.values(scenarios.invalidResults)) {
      expect(canConnect(previous, { ...result, ...values })).toBe(false)
    }
    expect(canConnect(missingIssue[0], missingIssue[1])).toBe(false)
    expect(canConnect(result, previewNext)).toBe(false)
    expect(canConnect({ ...previous, blue: null }, result)).toBe(false)
    expect(canConnect(result, { ...result, previousCode: result.code })).toBe(false)
  })

  it('保留 A01 的错误、正常、重复三次输入', () => {
    expect(resultsWithRetry.map(hasResult)).toEqual([false, true, true])
    expect(resultsWithRetry[1]).toEqual(resultsWithRetry[2])
  })

  it('跨年和休市后按明确前期关系连接', () => {
    const [oldYear, newYear] = scenarios.holidayAndNewYear
    expect(canConnect(oldYear, newYear)).toBe(true)
    expect(canConnect(newYear, oldYear)).toBe(false)
  })
})

describe('可控预览时钟', () => {
  it('在截止时切到新期，等待、公布、更正只改变原期结果', () => {
    const clock = createPreviewClock()
    expect(clock.now()).toBe(events.cutoff - 1)
    const before = clock.snapshot()
    expect(before.history.at(-1)?.code).toBe('2026141')
    expect(before.next).toMatchObject({ code: '2026142', reds: [], blue: null })

    clock.set(events.cutoff)
    const waiting = clock.snapshot()
    expect(waiting.next).toEqual(previewNext)
    expect(waiting.history.at(-1)).toEqual(before.next)
    clock.set(events.delayedPublication - 1)
    expect(clock.snapshot()).toEqual(waiting)

    clock.set(events.delayedPublication)
    const published = clock.snapshot()
    expect(published.history).toEqual(previewHistory)
    clock.set(events.correction)
    const correction = clock.snapshot()
    expect(correction.history.at(-1)).toMatchObject({ code: '2026142', blue: 9 })
    expect(correction.next).toEqual(previewNext)
    expect(published.history.at(-1)?.blue).toBe(8)
    expect(waiting.history.at(-1)?.blue).toBeNull()
    clock.set(events.cutoff - 1)
    expect(clock.snapshot()).toEqual(before)
  })
})
