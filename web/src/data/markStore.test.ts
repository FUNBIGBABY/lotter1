import { describe, expect, it } from 'vitest'
import type { Draw } from '../domain/draw'
import type { Mark } from '../domain/marks'
import { decodeAnalysis, decodeSummaries, listAnalyses, readAnalysis, writeAnalysis } from './markStore'
import { previewHistory } from './preview'

const target = '2026143'
const stamp = { schemaVersion: 1, version: 2, updatedAt: 100, target }
const range = { startCode: '2026133', endCode: '2026142', connected: true }
const header = { ...stamp, ...range, count: 2 }
const circle: Mark = { id: 'z', kind: 'circle', a: { code: '2026139', color: 'red', n: 8 } }
const line: Mark = { id: 'a', kind: 'line', a: circle.a, b: { code: target, color: 'blue', n: 16 } }
const first = { ...stamp, position: 0, mark: circle }
const second = { ...stamp, position: 1, mark: line }
const known: Draw = { code: '2026139', date: '2026-12-03', previousCode: null, reds: [1, 3, 5, 7, 9, 11], blue: 1 }
const review: Draw = {
  code: '2026141', date: '2026-12-08', previousCode: null, gapBefore: true, resultState: 'review', reds: [], blue: null,
}
const pending: Draw = {
  code: '2026142', date: '2026-12-10', previousCode: review.code, resultState: 'pending', reds: [], blue: null,
}
const archived = { ...header, startCode: review.code, snapshot: [known, review, pending] }

describe('按分析期保存标记', () => {
  it('重建按绘制顺序排列的图层，端点可在保存的范围之外', () => {
    const data = decodeAnalysis(target, header, [second, first])
    expect(data).toEqual({ target, ...range, version: stamp.version, marks: [circle, line] })
  })

  it('从未存储与已擦空有不同版本语义', () => {
    expect(decodeAnalysis(target, undefined, [])).toBeNull()
    expect(decodeAnalysis(target, { ...header, count: 0 }, [])).toMatchObject({ marks: [], version: 2 })
  })

  it('归档保留范围外的端点与历史缺口，允许保存完整 100 期', () => {
    expect(decodeAnalysis(target, archived, [first, second])).toEqual({
      target, version: stamp.version, startCode: review.code, endCode: pending.code,
      connected: true, marks: [circle, line], snapshot: [known, review, pending],
    })
    expect(decodeAnalysis(target, { ...header, snapshot: previewHistory }, [first, second])?.snapshot).toHaveLength(100)
    expect(decodeAnalysis(target, { ...archived, count: 0 }, [])).not.toHaveProperty('snapshot')
  })

  it('目录不含快照或标记，跳过空记录和损坏记录，旧数据与新数据按目标期排序', () => {
    const older = { ...header, target: '2026001', startCode: '2025149', endCode: '2025150', updatedAt: 200 }
    const bad = { ...header, target: '2026144' }
    const list = decodeSummaries([
      older, { ...bad, count: 0 }, { ...bad, count: -1 }, { ...bad, schemaVersion: 2 },
      { ...bad, updatedAt: NaN }, { ...bad, version: 0 }, { ...bad, snapshot: [] }, archived,
    ])
    expect(list).toEqual([
      { target, version: 2, updatedAt: 100, count: 2, startCode: review.code, endCode: pending.code, connected: true },
      { target: older.target, version: 2, updatedAt: 200, count: 2, startCode: older.startCode, endCode: older.endCode, connected: true },
    ])
    const short = { ...header, startCode: '1', endCode: '2' }
    expect(decodeSummaries([{ ...short, target: '9' }, { ...short, target: '10' }]).map(h => h.target)).toEqual(['10', '9'])
  })

  it('拒绝目标期、未来期、错序日期、错误前驱、范围缺失和未核实号码', async () => {
    const invalid: Draw[][] = [
      [], [...previewHistory, pending],
      [known, review, pending, { ...known, date: '2026-12-13', code: target, previousCode: pending.code }],
      [known, review, pending, { ...known, date: '2026-12-15', code: '2026144', previousCode: pending.code }],
      [{ ...known, date: '2026-11-31' }, review, pending],
      [{ ...known, date: review.date }, review, pending],
      [{ ...known, code: pending.code }, review, pending],
      [known, review, { ...pending, previousCode: known.code }],
      [known, review], [known, { ...pending, previousCode: known.code }],
      [known, { ...review, blue: 6 }, pending], [known, review, { ...pending, reds: [1] }],
      [{ ...known, blue: 0 }, review, pending],
    ]
    for (const snapshot of invalid) {
      expect(() => decodeAnalysis(target, { ...archived, snapshot }, [first, second])).toThrow()
      await expect(writeAnalysis({ ...archived, snapshot, marks: [circle, line] }, 2)).rejects.toThrow('无效')
    }
    const future = { ...line, b: { ...line.b, code: '2026144' } }
    expect(() => decodeAnalysis(target, archived, [first, { ...second, mark: future }])).toThrow()
  })

  it('不将孤立、缺失或错误版本的数据当作空分析', () => {
    expect(() => decodeAnalysis(target, undefined, [first])).toThrow()
    expect(() => decodeAnalysis(target, header, [first])).toThrow()
    expect(() => decodeAnalysis(target, header, [first, { ...second, version: 1 }])).toThrow()
    expect(() => decodeAnalysis(target, header, [first, { ...second, target: '2026142' }])).toThrow()
    expect(() => decodeAnalysis(target, { ...header, schemaVersion: 2 }, [first, second])).toThrow()
  })

  it('拒绝图层顺序、标识和号码异常', () => {
    expect(() => decodeAnalysis(target, header, [first, { ...second, position: 0 }])).toThrow()
    expect(() => decodeAnalysis(target, header, [first, { ...second, mark: circle }])).toThrow()
    const invalid = { ...line, b: { ...line.b, n: 17 } }
    expect(() => decodeAnalysis(target, header, [first, { ...second, mark: invalid }])).toThrow()
  })

  it('浏览器存储不可用时读写失败，不能向界面报告成功', async () => {
    await expect(listAnalyses()).rejects.toThrow('不支持本机存储')
    await expect(readAnalysis(target)).rejects.toThrow('不支持本机存储')
    await expect(writeAnalysis({ target, ...range, version: 0, marks: [circle] }, 0))
      .rejects.toThrow('不支持本机存储')
  })
})
