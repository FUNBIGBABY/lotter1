import type { Draw } from '../domain/draw'
import type { components } from './api.generated'
import { draw, DrawFailure, instant } from './drawApi'
import type { ReadonlyDataset } from './draws'
import type { Analysis } from './markStore'

// Only public issue coordinates go to /draws. Never send marks or credentials.
async function range(data: ReadonlyDataset, target: string, from: string, to: string,
  signal: AbortSignal): Promise<Draw[]> {
  signal.throwIfAborted()
  const query = new URLSearchParams({ from, to, generation: String(data.generation) })
  const response = await fetch('/api/v1/draws?' + query, { signal, credentials: 'omit', cache: 'no-store' })
  if (!response.ok) throw new DrawFailure('无法读取原期历史，请重新核实期次。')
  const result: components['schemas']['Draws'] = await response.json()
  signal.throwIfAborted()
  const rows = result.draws
  if (result.generation !== data.generation || result.source !== data.source ||
      result.current_code !== (data.next?.code ?? null) || !Array.isArray(rows) || rows.length > 100 ||
      rows[0]?.code !== from || rows.at(-1)?.code !== to) {
    throw new DrawFailure('历史数据已更新，请重新核实期次。')
  }
  const now = instant(data.serverNow)
  const seen = new Set<string>()
  return rows.map((row, index) => {
    const item = draw(row, now)
    const previous = rows[index - 1]
    if (item.code === target || item.code === result.current_code || seen.has(item.code) ||
      (previous && (item.date <= previous.draw_date || (!item.gapBefore && item.previousCode !== previous.code)))) {
      throw new DrawFailure('原期历史顺序异常，请重试。')
    }
    seen.add(item.code)
    return item
  })
}

export async function analysisHistory(record: Analysis, data: ReadonlyDataset, signal: AbortSignal): Promise<Analysis> {
  const { target, startCode, endCode } = record
  const at = data.history.findIndex(row => row.code === target)
  const before = at >= 0 ? data.history.slice(0, at) : data.next?.code === target ? data.history : []
  const available = new Map(before.map(row => [row.code, row]))
  if (!available.has(startCode) || !available.has(endCode)) {
    for (const row of await range(data, target, startCode, endCode, signal)) available.set(row.code, row)
  }
  // Changing the displayed range does not erase out-of-view marks. Recover
  // their rows too, without guessing issue order from the numeric labels.
  for (const mark of record.marks) {
    for (const point of mark.kind === 'circle' ? [mark.a] : [mark.a, mark.b]) {
      if (point.code === target || available.has(point.code)) continue
      const [row] = await range(data, target, point.code, point.code, signal)
      available.set(row.code, row)
    }
  }
  const snapshot = [...available.values()].sort((a, b) => a.date.localeCompare(b.date))
  const cutoff = at >= 0 ? data.history[at].date : data.next?.code === target ? data.next.date : null
  if (snapshot.some((row, i) => (cutoff && row.date >= cutoff) || row.date === snapshot[i - 1]?.date)) {
    throw new DrawFailure('历史期次与目标期不一致。')
  }
  return { ...record, snapshot }
}
