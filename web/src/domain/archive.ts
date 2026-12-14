import type { Analysis } from '../data/markStore'
import type { Draw } from './draw'
import type { Mark, Point } from './marks'

export function archiveWindow(record: Analysis, available: readonly Draw[]) {
  // Before snapshots were stored, we only knew the two boundary codes. Never
  // substitute the latest range, or put the actual target draw in its own plot.
  const rows = record.snapshot ?? available.filter(d => Number(d.code) < Number(record.target))
  const start = rows.findIndex(d => d.code === record.startCode)
  const end = rows.findIndex(d => d.code === record.endCode)
  if (start >= 0 && end >= start) return { rows, range: { start, end }, complete: true }
  const remaining = rows.filter(d => Number(d.code) >= Number(record.startCode) &&
    Number(d.code) <= Number(record.endCode))
  return { rows: remaining, range: { start: 0, end: remaining.length - 1 }, complete: false }
}

// If one end is out of view, show both ends together when following a mark.
export function revealMark(rows: readonly Draw[], mark: Mark, range: { start: number; end: number }) {
  const points = mark.kind === 'circle' ? [mark.a] : [mark.a, mark.b]
  const indices = points.map(p => rows.findIndex(d => d.code === p.code)).filter(i => i >= 0)
  const start = Math.min(range.start, ...indices)
  const end = Math.max(range.end, ...indices)
  return start === range.start && end === range.end ? range : { start, end }
}

// A user can open this illustration without adding a record to their own device.
export function exampleAnalysis(history: readonly Draw[]): Analysis | null {
  if (history.length < 2) return null
  const snapshot = history.slice(0, -1)
  const target = history.at(-1)!.code
  const source: Point = { code: snapshot.at(-1)!.code, color: 'red', n: 8 }
  return {
    version: 0, target, connected: true, snapshot,
    startCode: snapshot.slice(-10)[0].code, endCode: source.code,
    marks: [
      { id: 'circle', kind: 'circle', a: source },
      { id: 'line', kind: 'line', a: source, b: { code: target, color: 'red', n: 5 } },
      { id: 'blue', kind: 'circle', a: { code: target, color: 'blue', n: 16 } },
    ],
  }
}
