import { describe, expect, it } from 'vitest'
import { previewHistory } from '../data/preview'
import type { Analysis } from '../data/markStore'
import { archiveWindow, exampleAnalysis, revealMark } from './archive'

const sample = exampleAnalysis(previewHistory)!
const legacy: Analysis = { ...sample, snapshot: undefined }

describe('只读分析窗口', () => {
  it('示例与历史快照以目标期截止，当前窗口变动也使用保存时的历史', () => {
    expect(exampleAnalysis([])).toBeNull()
    expect(exampleAnalysis(previewHistory.slice(-1))).toBeNull()
    const { rows, range, complete } = archiveWindow(sample, [])
    expect(complete).toBe(true)
    expect(range).toEqual({ start: 89, end: 98 })
    expect(rows).toEqual(previewHistory.slice(0, -1))
    expect(rows.some(d => d.code === sample.target)).toBe(false)
  })

  it('兼容旧记录，只使用目标期之前的历史，窗口残缺时仅保留重叠部分', () => {
    const full = archiveWindow(legacy, previewHistory)
    expect(full.rows).toEqual(sample.snapshot)
    expect(full.complete).toBe(true)
    const partial = archiveWindow(legacy, previewHistory.slice(-4))
    expect(partial.complete).toBe(false)
    expect(partial.rows).toEqual(previewHistory.slice(-4, -1))
    expect(partial.range).toEqual({ start: 0, end: 2 })
    expect(archiveWindow(legacy, previewHistory.slice(-1)).rows).toEqual([])
    expect(archiveWindow(legacy, previewHistory.slice(0, 3)).rows).toEqual([])
  })

  it('定位时将连线两端都纳入范围，不把目标期当成历史行', () => {
    const { rows } = archiveWindow(sample, [])
    const range = { start: 12, end: 20 }
    const a = { code: rows[2].code, color: 'red', n: 8 } as const
    const b = { code: rows[51].code, color: 'blue', n: 8 } as const
    expect(revealMark(rows, { id: '1', kind: 'line', a, b }, range)).toEqual({ start: 2, end: 51 })
    expect(revealMark(rows, sample.marks[1], range)).toEqual({ start: 12, end: 98 })
    expect(revealMark(rows, sample.marks[2], range)).toBe(range)
  })
})
