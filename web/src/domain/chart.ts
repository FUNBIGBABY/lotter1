import { canConnect, hasResult, type Draw } from './draw'

export type Color = 'red' | 'blue'
export type Selection = { reds: readonly number[]; blue: number | null }
export const empty: Selection = { reds: [], blue: null }
export const digits = (n: number) => String(n).padStart(2, '0')
export const complete = (s: Selection) => s.reds.length === 6 && s.blue !== null

export function toggleBall(selection: Selection, color: Color, n: number): Selection {
  if (!Number.isInteger(n) || n < 1 || n > (color === 'red' ? 33 : 16)) return selection
  if (color === 'blue') return { ...selection, blue: selection.blue === n ? null : n }
  const { reds } = selection
  if (reds.includes(n)) return { ...selection, reds: reds.filter(r => r !== n) }
  if (reds.length === 6) return selection
  return { ...selection, reds: [...reds, n].sort((a, b) => a - b) }
}

// Sampling without replacement. Existing selections survive a partial fill.
export function randomFill(selection: Selection): Selection {
  const reds = [...selection.reds]
  const pool = Array.from({ length: 33 }, (_, i) => i + 1).filter(n => !reds.includes(n))
  while (reds.length < 6) {
    const index = Math.floor(Math.random() * pool.length)
    reds.push(pool.splice(index, 1)[0])
  }
  return { reds: reds.sort((a, b) => a - b), blue: selection.blue ?? Math.floor(Math.random() * 16) + 1 }
}

export const columns = Array.from({ length: 49 }, (_, index) => {
  const color: Color = index < 33 ? 'red' : 'blue'
  const n = index < 33 ? index + 1 : index - 32
  return { color, n, id: color + '-' + n, label: digits(n) }
})

// ViewBox units are grid cells, so CSS can resize the chart without measuring each ball.
export const pickerHeight = 1.4
export type Segment = {
  color: Color; x1: number; x2: number; y1: number; y2: number; forecast: boolean
}

export function buildLines(history: readonly Draw[], next: Draw, selection: Selection): Segment[] {
  const lines: Segment[] = []
  history.forEach((from, i) => {
    const following = history[i + 1]
    const forecast = !following
    const to = following ?? selection
    if (forecast ? !hasResult(from) || next.previousCode !== from.code : !canConnect(from, following)) return
    const y1 = i + 0.5
    const y2 = i + 1 + (forecast ? pickerHeight / 2 : 0.5)
    if (to.reds.length === 6) {
      from.reds.forEach((red, rank) => {
        lines.push({ color: 'red', x1: red - 0.5, x2: to.reds[rank] - 0.5, y1, y2, forecast })
      })
    }
    if (from.blue !== null && to.blue !== null) {
      lines.push({ color: 'blue', x1: 32.5 + from.blue, x2: 32.5 + to.blue, y1, y2, forecast })
    }
  })
  return lines
}
