import { digits, pickerHeight, type Color } from './chart'
import type { Draw } from './draw'

export type Point = { code: string; color: Color; n: number }
export type Mark =
  | { id: string; kind: 'circle'; a: Point }
  | { id: string; kind: 'line'; a: Point; b: Point }
export type Tool = 'circle' | 'line' | 'erase'

function isPoint(value: unknown): value is Point {
  if (!value || typeof value !== 'object') return false
  const { code, color, n } = value as Partial<Point>
  return typeof code === 'string' && /^\d+$/.test(code)
    && (color === 'red' || color === 'blue') && typeof n === 'number'
    && Number.isInteger(n) && n >= 1 && n <= (color === 'red' ? 33 : 16)
}

export function isMark(value: unknown): value is Mark {
  if (!value || typeof value !== 'object') return false
  const mark = value as Partial<Mark>
  if (typeof mark.id !== 'string' || !mark.id || !isPoint(mark.a)) return false
  if (mark.kind === 'circle') return !('b' in mark)
  return mark.kind === 'line' && isPoint(mark.b) && !samePoint(mark.a, mark.b)
}

export function samePoint(a: Point, b: Point) {
  return a.code === b.code && a.color === b.color && a.n === b.n
}

// The server may return the same drawings in a different order. Acknowledging
// them must not cancel an active line or clear the editor's undo stack.
export function sameMarks(current: readonly Mark[], incoming: readonly Mark[]) {
  if (current === incoming) return true
  if (current.length !== incoming.length) return false
  const byId = new Map(current.map(mark => [mark.id, mark]))
  return incoming.every(mark => {
    const saved = byId.get(mark.id)
    return saved && samePoint(saved.a, mark.a) && (mark.kind === 'circle'
      ? saved.kind === 'circle' : saved.kind === 'line' && samePoint(saved.b, mark.b))
  })
}

export const trialTarget = 'trial'

export function pointLabel(p: Point, target: string) {
  return (p.code === target ? (target === trialTarget ? '试选行' : '下一期') : p.code + ' 期') +
    (p.color === 'red' ? '红 ' : '蓝 ') + digits(p.n)
}

// Coordinates use the same units as the trend SVG. Never persist a row index.
export function projectMarks(marks: readonly Mark[], draws: readonly Draw[], target: string) {
  const rows = new Map(draws.map((d, i) => [d.code, i + 0.5]))
  rows.set(target, draws.length + pickerHeight / 2)
  const position = (p: Point) => ({
    x: (p.color === 'blue' ? 33 : 0) + p.n - 0.5, y: rows.get(p.code)!,
  })
  return marks
    .filter(m => rows.has(m.a.code) && (m.kind === 'circle' || rows.has(m.b.code)))
    .map(m => ({ mark: m, start: position(m.a), end: m.kind === 'line' ? position(m.b) : null }))
}

export type Projected = ReturnType<typeof projectMarks>
type Coordinate = { x: number; y: number }

// Prefer explicit endpoints. Otherwise hit-test the visible segment in CSS pixels.
export function eraseTarget(visible: Projected, point: Point,
  pointer?: { x: number; y: number; columnWidth: number; rowHeight: number }) {
  let closest: string | undefined
  let limit = 7
  for (let i = visible.length - 1; i >= 0; i--) {
    const { mark, start, end } = visible[i]
    if (samePoint(mark.a, point) || (mark.kind === 'line' && samePoint(mark.b, point))) return mark.id
    if (!end || !pointer) continue
    const offset = (p: Coordinate) => ({
      x: p.x * pointer.columnWidth - pointer.x,
      y: p.y * pointer.rowHeight - pointer.y,
    })
    const a = offset(start)
    const b = offset(end)
    const dx = b.x - a.x
    const dy = b.y - a.y
    const t = Math.max(0, Math.min(1, -(a.x * dx + a.y * dy) / (dx * dx + dy * dy)))
    const distance = Math.hypot(a.x + t * dx, a.y + t * dy)
    if (distance < limit) {
      limit = distance
      closest = mark.id
    }
  }
  return closest
}

type Snapshot = readonly Mark[]
export type Editor = {
  tool: Tool | null
  start: Point | null
  hidden: boolean
  marks: Snapshot
  undo: Snapshot[]
  redo: Snapshot[]
}

export function newEditor(marks: Snapshot = []): Editor {
  return { tool: null, start: null, hidden: false, marks, undo: [], redo: [] }
}

type Action =
  | { type: 'load'; marks: Snapshot }
  | { type: 'sync'; marks: Snapshot }
  | { type: 'tool'; tool: Tool | null }
  | { type: 'cancel' | 'undo' | 'redo' | 'visibility' }
  | { type: 'erase'; id: string }
  | { type: 'draw'; point: Point; id: string }

function edit(state: Editor, marks: Snapshot): Editor {
  return { ...state, start: null, marks, undo: [...state.undo.slice(-99), state.marks], redo: [] }
}

export function markReducer(state: Editor, action: Action): Editor {
  switch (action.type) {
    case 'load': return newEditor(action.marks)
    case 'sync':
      // Keep the active tool (and a line's first click) when another device
      // writes. Undo must never restore a superseded server snapshot.
      return { ...state, marks: action.marks, hidden: state.hidden && !!action.marks.length, undo: [], redo: [] }
    case 'tool': return { ...state, tool: action.tool, start: null, hidden: action.tool ? false : state.hidden }
    case 'visibility': return { ...state, hidden: !state.hidden, start: null }
    case 'cancel': return { ...state, start: null }
  }
  if (!state.tool || state.hidden) return state
  const { marks, start } = state
  switch (action.type) {
    case 'undo':
    case 'redo': {
      if (start) return { ...state, start: null }
      const from = action.type
      const to = from === 'undo' ? 'redo' : 'undo'
      const previous = state[from].at(-1)
      if (!previous) return state
      return { ...state, marks: previous, [from]: state[from].slice(0, -1), [to]: [...state[to], marks] }
    }
    case 'erase':
      if (state.tool !== 'erase' || !marks.some(m => m.id === action.id)) return state
      return edit(state, marks.filter(m => m.id !== action.id))
    case 'draw': {
      const { point, id } = action
      if (state.tool === 'erase') return state
      if (state.tool === 'circle') {
        const match = marks.find(m => m.kind === 'circle' && samePoint(m.a, point))
        return edit(state, match ? marks.filter(m => m !== match) : [...marks, { id, kind: 'circle', a: point }])
      }
      if (!start) return { ...state, start: point }
      const duplicate = marks.some(m => m.kind === 'line' && (
        (samePoint(m.a, start) && samePoint(m.b, point)) ||
        (samePoint(m.b, start) && samePoint(m.a, point))
      ))
      if (samePoint(start, point) || duplicate) return { ...state, start: null }
      return edit(state, [...marks, { id, kind: 'line', a: start, b: point }])
    }
  }
}
