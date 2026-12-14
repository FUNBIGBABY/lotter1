import { describe, expect, it } from 'vitest'
import { previewHistory, previewNext } from '../data/preview'
import { eraseTarget, isMark, markReducer, newEditor, projectMarks, sameMarks, type Mark, type Point } from './marks'

const a: Point = { code: '2026139', color: 'red', n: 8 }
const b: Point = { code: '2026141', color: 'red', n: 16 }
const c: Point = { code: previewNext.code, color: 'blue', n: 8 }
const circle: Mark = { id: '1', kind: 'circle', a }
const line: Mark = { id: '2', kind: 'line', a, b }
const draw = (point: Point, id: string) => ({ type: 'draw' as const, point, id })
const history = previewHistory.slice(-4)

describe('按期定位', () => {
  it('回执重排不会重置撤销栈，不同编号或端点仍算作外部更改', () => {
    expect(sameMarks([circle, line], [structuredClone(line), structuredClone(circle)])).toBe(true)
    expect(sameMarks([circle], [{ ...circle, id: '3' }])).toBe(false)
    expect(sameMarks([line], [{ ...line, b: c }])).toBe(false)
    expect(sameMarks([circle, line], [line])).toBe(false)
  })

  it('区分红蓝、期号、下一期及不完整端点', () => {
    const marks: Mark[] = [circle, line, { ...line, id: '3', b: c }]
    const all = projectMarks(marks, history, previewNext.code)
    expect(all[0].start).toEqual({ x: 7.5, y: 0.5 })
    expect(all[1].end).toEqual({ x: 15.5, y: 2.5 })
    expect(all[2].end).toEqual({ x: 40.5, y: 4.7 })
    expect(projectMarks(marks, history.slice(1), previewNext.code)).toHaveLength(0)
    expect(projectMarks(marks, previewHistory, previewNext.code)[0].start.y).toBe(96.5)
  })

  it('不能读取越界号码、同一端点或残缺图形', () => {
    expect(isMark({ ...line, b: c })).toBe(true)
    expect(isMark({ ...circle, a: { ...c, n: 17 } })).toBe(false)
    expect(isMark({ ...line, b: a })).toBe(false)
    expect(isMark({ ...line, b: undefined })).toBe(false)
    expect(isMark({ ...circle, a: { ...a, code: '' } })).toBe(false)
  })

  it('擦除优先使用端点，也能擦到线段中部，但不延长线段', () => {
    const visible = projectMarks([circle, line], history, previewNext.code)
    const pointer = { x: 11.5 * 30, y: 1.5 * 40, columnWidth: 30, rowHeight: 40 }
    expect(eraseTarget(visible, a)).toBe(line.id)
    expect(eraseTarget(visible, c, pointer)).toBe(line.id)
    expect(eraseTarget(visible, c, { ...pointer, x: 19.5 * 30, y: 3.5 * 40 })).toBeUndefined()
    expect(eraseTarget([], a)).toBeUndefined()
  })
})

describe('标记工具', () => {
  it('另一台设备的更改保留当前工具和连线起点，清除已过期的撤销记录', () => {
    let state = markReducer(newEditor(), { type: 'tool', tool: 'circle' })
    state = markReducer(state, draw(a, 'a'))
    state = markReducer(state, { type: 'tool', tool: 'line' })
    state = markReducer(state, draw(b, 'b'))
    expect(state.undo).toHaveLength(1)
    const fresh = markReducer(state, { type: 'sync', marks: [circle] })
    expect(fresh).toMatchObject({ tool: 'line', start: b, marks: [circle], undo: [], redo: [] })
    expect(markReducer(fresh, draw(c, 'c')).marks).toEqual([circle, { kind: 'line', id: 'c', a: b, b: c }])
  })

  it('重复圈号取消，对同一列不同期的标记无影响', () => {
    let s = markReducer(newEditor(), { type: 'tool', tool: 'circle' })
    s = markReducer(s, draw(a, '1'))
    s = markReducer(s, draw({ ...a, code: b.code }, '2'))
    s = markReducer(s, draw(a, '3'))
    expect(s.marks.map(m => m.id)).toEqual(['2'])
    expect(markReducer(s, { type: 'undo' }).marks).toHaveLength(2)
  })

  it('同点取消、忽略反向重复线，未完成的线不占用撤销记录', () => {
    let s = markReducer(newEditor([line]), { type: 'tool', tool: 'line' })
    s = markReducer(s, draw(a, '3'))
    expect(markReducer(s, { type: 'undo' }).start).toBeNull()
    s = markReducer(s, draw(a, '4'))
    expect(s.start).toBeNull()
    s = markReducer(markReducer(s, draw(b, '5')), draw(a, '6'))
    expect(s.marks).toEqual([line])
    expect(s.undo).toHaveLength(0)
    expect(markReducer(markReducer(s, draw(b, '7')), draw(c, '8')).marks).toHaveLength(2)
  })

  it('隐藏和退出不擦除，撤销后进行新的编辑会清空重做', () => {
    const initial = newEditor([circle])
    expect(markReducer(initial, draw(b, '2'))).toBe(initial)
    let s = markReducer(initial, { type: 'tool', tool: 'erase' })
    const hidden = markReducer(s, { type: 'visibility' })
    expect(markReducer(hidden, { type: 'erase', id: '1' })).toBe(hidden)
    s = markReducer(s, { type: 'erase', id: '1' })
    s = markReducer(s, { type: 'undo' })
    expect(s.marks).toEqual([circle])
    expect(markReducer(s, { type: 'redo' }).marks).toHaveLength(0)
    s = markReducer(s, { type: 'tool', tool: 'circle' })
    s = markReducer(s, draw(b, '2'))
    expect(s.redo).toHaveLength(0)
    expect(markReducer(s, { type: 'tool', tool: null }).marks).toEqual(s.marks)
  })
})
