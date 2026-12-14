import { afterEach, expect, it, vi } from 'vitest'
import { archiveWindow, revealMark } from '../domain/archive'
import { projectMarks } from '../domain/marks'
import type { ReadonlyDataset } from './draws'
import type { Analysis } from './markStore'
import { analysisHistory } from './analysisHistory'
import { previewHistory, previewNext } from './preview'

const history = previewHistory.slice(-6)
const [earlier, start, end, target] = history
const record: Analysis = {
  version: 2, target: target.code, startCode: start.code, endCode: end.code, connected: false,
  marks: [
    { id: '1', kind: 'circle', a: { code: end.code, color: 'red', n: 8 } },
    { id: '2', kind: 'line', a: { code: earlier.code, color: 'red', n: 9 },
      b: { code: target.code, color: 'blue', n: 16 } },
  ],
}
const data: ReadonlyDataset = {
  history, next: previewNext, latest: history.at(-1)!, source: 'sample', generation: 4,
  serverNow: '2027-06-15T12:00:00+08:00',
}
const later = { ...data, history: history.slice(-1) }
const fetchMock = vi.fn<typeof fetch>()
function answer(rows: typeof history, generation = 4) {
  return Response.json({ source: 'sample', generation, current_code: previewNext.code,
    draws: rows.map(d => ({
      code: d.code, draw_date: d.date, previous_code: d.previousCode, gap_before: false,
      result_state: 'verified', version: 1, reds: d.reds, blue: d.blue,
    })),
  })
}
afterEach(() => { vi.unstubAllGlobals(); fetchMock.mockReset() })

it('uses only the rows preceding this target, even after its result was published', async () => {
  vi.stubGlobal('fetch', fetchMock)
  const restored = await analysisHistory(record, data, new AbortController().signal)
  expect(fetchMock).not.toHaveBeenCalled()
  expect(restored.snapshot).toEqual([earlier, start, end])
  expect(restored.connected).toBe(false)
  expect(record.snapshot).toBeUndefined()
})

it('recovers the original bounds and both endpoints after the live history has moved on', async () => {
  vi.stubGlobal('fetch', fetchMock.mockResolvedValueOnce(answer([start, end])).mockResolvedValueOnce(answer([earlier])))
  const restored = await analysisHistory(record, later, new AbortController().signal)
  const { rows, range } = archiveWindow(restored, later.history)
  expect(rows.map(row => row.code)).toEqual([earlier.code, start.code, end.code])
  expect(range).toEqual({ start: 1, end: 2 })
  expect(revealMark(rows, record.marks[1], range)).toEqual({ start: 0, end: 2 })
  const projected = projectMarks(restored.marks, rows, record.target)
  expect(projected[1].start).toEqual({ x: 8.5, y: 0.5 })
  expect(projected[1].end).toEqual({ x: 48.5, y: 3.7 })
  expect(fetchMock.mock.calls.map(([url, init]) => {
    expect(init).toMatchObject({ credentials: 'omit', cache: 'no-store' })
    return url
  })).toEqual([
    '/api/v1/draws?from=' + start.code + '&to=' + end.code + '&generation=4',
    '/api/v1/draws?from=' + earlier.code + '&to=' + earlier.code + '&generation=4',
  ])
})

it('rejects a changed generation, wrong boundaries and a target hidden inside the range', async () => {
  vi.stubGlobal('fetch', fetchMock)
  for (const response of [answer([start, end], 5), answer([earlier, start, end]), answer([start, target, end])]) {
    fetchMock.mockResolvedValueOnce(response)
    await expect(analysisHistory(record, later, new AbortController().signal)).rejects.toThrow()
  }
  expect(fetchMock).toHaveBeenCalledTimes(3)
})

it('does not fetch more rows after closing or switching sessions during the first read', async () => {
  const controller = new AbortController()
  vi.stubGlobal('fetch', fetchMock.mockImplementationOnce(async () => {
    controller.abort()
    return answer([start, end])
  }))
  await expect(analysisHistory(record, later, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(fetchMock).toHaveBeenCalledTimes(1)
})
