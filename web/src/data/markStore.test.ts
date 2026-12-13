import { describe, expect, it } from 'vitest'
import type { Mark } from '../domain/marks'
import { decodeAnalysis, readAnalysis, writeAnalysis } from './markStore'

const target = '2026143'
const stamp = { schemaVersion: 1, version: 2, updatedAt: 100, target }
const range = { startCode: '2026133', endCode: '2026142', connected: true }
const header = { ...stamp, ...range, count: 2 }
const circle: Mark = { id: 'z', kind: 'circle', a: { code: '2026139', color: 'red', n: 8 } }
const line: Mark = { id: 'a', kind: 'line', a: circle.a, b: { code: target, color: 'blue', n: 16 } }
const first = { ...stamp, position: 0, mark: circle }
const second = { ...stamp, position: 1, mark: line }

describe('按分析期保存标记', () => {
  it('重建按绘制顺序排列的图层，端点可在保存的范围之外', () => {
    const data = decodeAnalysis(target, header, [second, first])
    expect(data).toEqual({ target, ...range, version: stamp.version, marks: [circle, line] })
  })

  it('从未存储与已擦空有不同版本语义', () => {
    expect(decodeAnalysis(target, undefined, [])).toBeNull()
    expect(decodeAnalysis(target, { ...header, count: 0 }, [])).toMatchObject({ marks: [], version: 2 })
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
    await expect(readAnalysis(target)).rejects.toThrow('不支持本机存储')
    await expect(writeAnalysis({ target, ...range, version: 0, marks: [circle] }, 0))
      .rejects.toThrow('不支持本机存储')
  })
})
