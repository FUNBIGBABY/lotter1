import { canConnect, hasResult, type Draw } from './draw'

export type Color = 'red' | 'blue'
export type Selection = { reds: readonly number[]; blue: number | null }
export const empty: Selection = { reds: [], blue: null }
export const digits = (n: number) => String(n).padStart(2, '0')
export const complete = (s: Selection) => s.reds.length === 6 && s.blue !== null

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

export function countHits(history: readonly Draw[]) {
  const counts = columns.map(() => 0)
  let verified = 0
  for (const draw of history) {
    if (!hasResult(draw)) continue
    verified++
    for (const n of draw.reds) counts[n - 1]++
    counts[32 + draw.blue]++
  }
  return { counts, verified }
}

export function canForecast(from: Draw | undefined, next: Draw | null) {
  return !!from && !!next && !next.gapBefore && next.previousCode === from.code &&
    next.code !== from.code && hasResult(from)
}

export function buildLines(history: readonly Draw[], next: Draw | null, selection: Selection, activeRow = 0): Segment[] {
  const lines: Segment[] = []
  history.forEach((from, i) => {
    const following = history[i + 1]
    const forecast = !following
    const to = following ?? selection
    if (forecast ? !canForecast(from, next) : !canConnect(from, following)) return
    const y1 = i + 0.5
    // Row zero is the main draft. Only the dashed lines follow the focused row.
    const y2 = i + 1 + (forecast ? pickerHeight * (activeRow + 0.5) : 0.5)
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
