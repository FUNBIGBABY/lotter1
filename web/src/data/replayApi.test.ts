import { afterEach, expect, it, vi } from 'vitest'
import type { components } from './api.generated'
import { loadReplay, ReplayClosed, ReplayFailure, revealReplay } from './replayApi'

type Api = components['schemas']
const target = { code: '2026142', draw_date: '2026-12-10', previous_code: '2026141', gap_before: false }
const version = {
  source: 'snapshot', generation: 5, server_now: '2026-12-12T08:00:00+08:00',
  request_id: 'a4c06929-f38a-4b25-9991-20bc32722aa0',
} as const
const answer: Api['Issue'] = {
  ...target, schedule_state: 'pending', selection_from: null, cutoff_at: null,
  result_state: 'verified', reds: [1, 3, 5, 15, 21, 22], blue: 9, version: 2,
  result_checked_at: '2026-12-11T08:15:00+08:00',
}
const prior: Api['Issue'] = {
  ...answer, code: '2026141', draw_date: '2026-12-08', previous_code: null,
  reds: [3, 7, 8, 13, 17, 33], blue: 12, version: 1, result_checked_at: '2026-12-08T22:00:00+08:00',
}
const windowBody: Api['ReplayHistory'] = { ...version, target, draws: [prior] }
const result: Api['ReplayReveal'] = { ...version, draw: answer }
const following = { code: '01', draw_date: '2026-12-13', previous_code: target.code, gap_before: false }
const continued: Api['ReplayReveal'] = {
  ...result, server_now: '2026-12-13T22:20:00+08:00', next_target: following,
}
const signal = new AbortController().signal
const base = '/api/v1/replay/2026142/'
const init = { signal, cache: 'no-store', credentials: 'omit', redirect: 'error' }

function serve(...responses: unknown[]) {
  const fetch = vi.fn(async () => Response.json(responses.shift()))
  vi.stubGlobal('fetch', fetch)
  return fetch
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

it('只请求截断历史，主动揭晓才按相同批次发起 POST，目标行始终为空', async () => {
  const api = serve(windowBody, result, windowBody)
  const data = await loadReplay(target.code, signal)
  expect(api).toHaveBeenCalledExactlyOnceWith(base + 'history', { ...init, method: 'GET' })
  expect(data.history.map(row => row.code)).toEqual([prior.code])
  expect(data.target).toEqual({
    code: target.code, date: target.draw_date, previousCode: prior.code, gapBefore: false,
    resultState: 'pending', reds: [], blue: null,
  })
  await expect(revealReplay(data, signal)).resolves.toMatchObject({
    draw: { code: target.code, reds: answer.reds, blue: answer.blue, resultVersion: 2 }, next: null,
  })
  expect(api).toHaveBeenNthCalledWith(2, base + 'reveal?generation=5', { ...init, method: 'POST' })
  expect(data.target.reds).toEqual([])
  expect(await loadReplay(target.code, signal)).toEqual(data)
  expect(api).toHaveBeenCalledTimes(3)
})

it('揭晓仅解析紧邻的下一期空白标识，不按期号推算或预取', async () => {
  const api = serve(windowBody, continued, { ...result, next_target: null })
  const data = await loadReplay(target.code, signal)
  const revealed = await revealReplay(data, signal)
  expect(revealed.draw.code).toBe(target.code)
  expect(revealed.next).toEqual({
    code: following.code, date: following.draw_date, previousCode: target.code,
    gapBefore: false, resultState: 'pending', reds: [], blue: null,
  })
  expect(api).toHaveBeenCalledTimes(2)
  expect((await revealReplay(data, signal)).next).toBeNull()
})

it('拒绝下一期携带号码、重复期号、断档或日期异常', async () => {
  serve(windowBody)
  const data = await loadReplay(target.code, signal)
  for (const patch of [
    { reds: answer.reds }, { blue: null }, { result_state: 'verified' }, { version: 1 },
    { code: prior.code }, { code: target.code }, { code: 'oops' },
    { previous_code: prior.code }, { previous_code: null, gap_before: true },
    { draw_date: target.draw_date }, { draw_date: '2026-12-14' },
  ]) {
    const api = serve({ ...continued, next_target: { ...following, ...patch } })
    await expect(revealReplay(data, signal)).rejects.toBeInstanceOf(ReplayFailure)
    expect(api).toHaveBeenCalledTimes(1)
  }
})

it('允许空历史、非数字顺序的期号、缺口及核验中的空号码', async () => {
  const first = { ...target, previous_code: null }
  const review = {
    ...prior, code: '0001', previous_code: null, gap_before: true,
    result_state: 'review', version: null, result_checked_at: null, reds: [], blue: null,
  }
  const older = { ...prior, code: '9000', draw_date: '2026-12-06' }
  serve({ ...windowBody, target: first, draws: [] },
    { ...windowBody, target: { ...target, previous_code: review.code }, draws: [older, review] })
  await expect(loadReplay(target.code, signal)).resolves.toMatchObject({ history: [] })
  const data = await loadReplay(target.code, signal)
  expect(data.history.map(d => d.code)).toEqual(['9000', '0001'])
  expect(data.history[1]).toMatchObject({ gapBefore: true, resultState: 'review', reds: [], blue: null })
})

it('保留第 100 行之前的前驱引用，历史超过 100 期时拒收', async () => {
  const rows = Array.from({ length: 101 }, (_, i) => ({
    ...prior, code: String(i), previous_code: i ? String(i - 1) : null,
    draw_date: new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10),
  }))
  const body = { ...windowBody, target: { ...target, previous_code: '100' }, draws: rows }
  serve({ ...body, draws: rows.slice(1) }, body)
  const data = await loadReplay(target.code, signal)
  expect(data.history).toHaveLength(100)
  expect(data.history[0].previousCode).toBe('0')
  await expect(loadReplay(target.code, signal)).rejects.toBeInstanceOf(ReplayFailure)
})

it('混入当期、目标期、额外字段或后续号码时整组拒收', async () => {
  for (const fields of [
    { latest_draw: answer }, { next_target: following }, { target: answer }, { target: { ...target, blue: 9 } },
    { draws: [{ ...prior, next: answer }] }, { draws: [{ ...prior, code: target.code }] },
    { draws: [{ ...prior, draw_date: '2026-12-11', result_checked_at: null }] },
    { draws: [{ ...prior, result_state: 'review' }] }, { draws: [{ ...prior, previous_code: target.code }] },
    { draws: [prior, prior] },
    { target: { ...target, code: '2026143' } }, { target: { ...target, draw_date: '2026-12-13' } },
    { target: { ...target, draw_date: '2026-02-30' } }, { target: { ...target, draw_date: [target.draw_date] } },
    { target: { ...target, previous_code: '2026139' } },
    { draws: [] }, { draws: null }, { source: 'offline' }, { generation: 1.5 },
    { server_now: '2026-12-12T12:00:00' },
  ]) {
    const api = serve({ ...windowBody, ...fields })
    await expect(loadReplay(target.code, signal)).rejects.toBeInstanceOf(ReplayFailure)
    expect(api).toHaveBeenCalledTimes(1)
  }
})

it('揭晓只接受原目标已核实的唯一结果，拒绝串期、时间回退和批次变化', async () => {
  serve(windowBody)
  const data = await loadReplay(target.code, signal)
  for (const fields of [
    { draw: prior }, { draw: { ...answer, draw_date: '2026-12-09', result_checked_at: null } },
    { draw: { ...answer, previous_code: null, gap_before: true } },
    { draw: { ...answer, result_state: 'pending', version: null, result_checked_at: null, reds: [], blue: null } },
    { draw: { ...answer, result_checked_at: '2026-12-12T08:00:01+08:00' } },
    { draw: { ...answer, blue: 17 } }, { draws: [prior] }, { source: 'sample' }, { generation: 6 },
    { server_now: '2026-12-12T07:59:59+08:00' },
  ]) {
    const api = serve({ ...result, ...fields })
    await expect(revealReplay(data, signal)).rejects.toBeInstanceOf(ReplayFailure)
    expect(api).toHaveBeenCalledTimes(1)
  }
})

it('回放关闭后历史和揭晓均停止，不回到当期取数或显示服务端原文', async () => {
  serve(windowBody)
  const data = await loadReplay(target.code, signal)
  const api = vi.fn(async () => new Response('不可显示服务端原文', { status: 403 }))
  vi.stubGlobal('fetch', api)
  await expect(loadReplay(target.code, signal)).rejects.toBeInstanceOf(ReplayClosed)
  await expect(revealReplay(data, signal)).rejects.toBeInstanceOf(ReplayClosed)
  expect(api).toHaveBeenCalledTimes(2)
})

it('批次冲突只提示重新读取，不自动刷新或再次揭晓', async () => {
  serve(windowBody)
  const data = await loadReplay(target.code, signal)
  const conflict = { error: { code: 'STALE_GENERATION', message: '不可显示服务端原文' } }
  const api = vi.fn(async () => Response.json(conflict, { status: 409 }))
  vi.stubGlobal('fetch', api)
  await expect(revealReplay(data, signal)).rejects.toMatchObject({
    reload: true, message: '开奖数据已更新，请重新读取回放后再揭晓。',
  })
  expect(api).toHaveBeenCalledTimes(1)
})

it('正式游客包拒绝样本，连接失败和损坏响应都不会转去真实接口或离线演示', async () => {
  vi.stubEnv('MODE', 'guest')
  const api = vi.fn()
    .mockResolvedValueOnce(Response.json({ ...windowBody, source: 'sample' }))
    .mockResolvedValueOnce(new Response('<html>'))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(new Response('', { status: 503 }))
  vi.stubGlobal('fetch', api)
  for (let i = 0; i < 4; i++) await expect(loadReplay(target.code, signal)).rejects.toBeInstanceOf(ReplayFailure)
  expect(api.mock.calls.map(call => call[0])).toEqual(Array(4).fill(base + 'history'))
})

it('无效期号和已取消请求不发出，取消后晚到的结果不交给页面', async () => {
  const api = serve(windowBody)
  for (const code of ['', '1/../state', '1?code=1', ' 2026142', '2026142.0']) {
    await expect(loadReplay(code, signal)).rejects.toBeInstanceOf(ReplayFailure)
  }
  const controller = new AbortController()
  controller.abort()
  await expect(loadReplay(target.code, controller.signal)).rejects.toBe(controller.signal.reason)
  expect(api).not.toHaveBeenCalled()
  const data = await loadReplay(target.code, signal)
  const next = new AbortController()
  serve(result)
  const pending = revealReplay(data, next.signal)
  next.abort()
  await expect(pending).rejects.toBe(next.signal.reason)
})
