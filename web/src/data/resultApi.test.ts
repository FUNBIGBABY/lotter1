import { afterEach, expect, it, vi } from 'vitest'
import type { components } from './api.generated'
import { DrawFailure, loadDraws } from './drawApi'

type Issue = components['schemas']['Issue']
const result: Issue = {
  code: '2026142', draw_date: '2026-12-10', previous_code: null, gap_before: false,
  schedule_state: 'pending', selection_from: null, cutoff_at: null, result_state: 'verified',
  version: 2, result_checked_at: '2026-12-11T08:15:00+08:00', reds: [1, 3, 5, 15, 21, 22], blue: 9,
}

function serve(latest: Issue, row = latest, replay?: unknown) {
  const confirmed = latest.result_state === 'verified'
  const common = { source: 'snapshot', generation: 3, request_id: 'test' }
  const state = {
    ...common, server_now: '2026-12-11T08:20:00+08:00', current_issue: null, replay_enabled: replay,
    latest_draw: confirmed ? latest : null, pending_issues: confirmed ? [] : [latest],
    history_count: 1, history_from: row.code, history_to: row.code,
  }
  const range = { ...common, current_code: null, draws: [row] }
  const fetch = vi.fn(async (url: string) => Response.json(url === '/api/v1/state' ? state : range))
  vi.stubGlobal('fetch', fetch)
  return fetch
}

const signal = new AbortController().signal
afterEach(() => vi.unstubAllGlobals())

it('回放开关只认明确开放，复用同一批次的历史时仍跟随服务端', async () => {
  serve(result, result, true)
  const live = await loadDraws(signal)
  expect(live.canReplay).toBe(true)
  for (const value of [false, undefined, 'true', 1]) {
    const api = serve(result, result, value)
    const refreshed = await loadDraws(signal, live)
    expect(refreshed.canReplay).toBe(false)
    expect(refreshed.history).toBe(live.history)
    expect(api).toHaveBeenCalledTimes(1)
  }
})

it('核验时间可以省略，旧接口仍按结果版本核对', async () => {
  serve({ ...result, result_checked_at: undefined })
  const data = await loadDraws(signal)
  expect(data.history[0].resultVersion).toBe(2)
  expect(data.history[0].resultCheckedAt).toBeUndefined()
})

it('拒绝未来或没有时区的核验时间，核验中的期次也不应携带旧时间', async () => {
  for (const result_checked_at of ['2026-12-11T08:20:01+08:00', '2026-12-11T08:15:00']) {
    serve({ ...result, result_checked_at })
    await expect(loadDraws(signal)).rejects.toBeInstanceOf(DrawFailure)
  }
  serve({ ...result, result_state: 'review', version: null, reds: [], blue: null })
  await expect(loadDraws(signal)).rejects.toBeInstanceOf(DrawFailure)
})

it('状态和历史必须对应同一次核验，复用发布批次时也检查单期版本', async () => {
  for (const row of [{ ...result, version: 1 }, { ...result, result_checked_at: '2026-12-11T00:00:00Z' }]) {
    serve(result, row)
    await expect(loadDraws(signal)).rejects.toBeInstanceOf(DrawFailure)
  }
  serve(result, { ...result, result_checked_at: '2026-12-11T00:15:00Z' })
  const data = await loadDraws(signal)
  expect(data.history[0].resultCheckedAt).toBe('2026-12-11T00:15:00Z')
  const fetch = serve({ ...result, version: 1 })
  await expect(loadDraws(signal, data)).rejects.toBeInstanceOf(DrawFailure)
  expect(fetch).toHaveBeenCalledTimes(1)
})
