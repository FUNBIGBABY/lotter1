import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createHistory } from '../domain/picker'
import { requestSuggestion } from '../features/assistantTrialApi'
import { getSession } from './authApi'
import { hasDatabase } from './database'
import { loadDraws } from './drawApi'
import { readDrawUpdate } from './drawUpdate'

vi.hoisted(() => vi.stubEnv('MODE', 'live'))

const fetchMock = vi.fn<typeof fetch>()
const { signal } = new AbortController()
const now = '2026-12-15T15:05:00+08:00'
const update = {
  generation: 1, status: 'waiting', latest_code: null, verified_count: 0, checked_at: now,
  last_success_at: null, next_check_at: '2026-12-15T16:05:00+08:00', issues: [], sources: ['广西福彩', '上海福彩'],
}

beforeEach(() => {
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('location', new URL('http://127.0.0.1:5199/'))
  vi.stubGlobal('navigator', {})
  vi.stubGlobal('fetch', fetchMock.mockReset())
})
afterEach(() => vi.unstubAllGlobals())

it('真实版拒绝旧版个人库握手，仅接受明确的 live 响应', async () => {
  const id = crypto.randomUUID()
  const session = { email: 'p***@example.invalid', csrf: 'a'.repeat(64), stage: 'write' }
  for (const storage of ['persistent', 'temporary', '', 'live, live', 'live']) {
    fetchMock.mockResolvedValueOnce(Response.json({ ...session, request_id: id }, { headers: {
      'X-Request-ID': id, 'Cache-Control': 'no-store', 'X-Shicai-Personal': '1', 'X-Shicai-Storage': storage,
    } }))
    if (storage === 'live') await expect(getSession()).resolves.toEqual(session)
    else await expect(getSession()).rejects.toMatchObject({ code: 'AUTH_UNAVAILABLE' })
  }
})

it('演示、本机快照与真实个人版号码单使用独立的 IndexedDB', async () => {
  const databases = vi.fn().mockResolvedValueOnce([{ name: 'shicai-api-sample' }, { name: 'shicai-api-snapshot' }])
    .mockResolvedValueOnce([{ name: 'shicai-personal-live' }])
  vi.stubGlobal('indexedDB', { databases })
  expect(await hasDatabase()).toBe(false)
  expect(await hasDatabase()).toBe(true)
})

it('无当期安排时可读取快照，拒绝切换到演示数据', async () => {
  const state = {
    source: 'snapshot', generation: 1, server_now: now, current_issue: null, latest_draw: null,
    pending_issues: [], history_count: 0, history_from: null, history_to: null,
  }
  fetchMock.mockResolvedValueOnce(Response.json(state))
  const data = await loadDraws(signal)
  expect(data).toMatchObject({ source: 'snapshot', next: null, history: [] })
  fetchMock.mockResolvedValueOnce(Response.json({ ...state, source: 'sample' }))
  await expect(loadDraws(signal, data)).rejects.toThrow('来源未通过核验')
  expect(fetchMock).toHaveBeenCalledTimes(2)
})

it('只读取本机自动更新状态，离线或核验中不触发外部下载', async () => {
  for (const status of ['waiting', 'updating', 'ok', 'offline', 'review']) {
    fetchMock.mockResolvedValueOnce(Response.json({ ...update, status }))
    await expect(readDrawUpdate(signal)).resolves.toMatchObject({ status })
    expect(fetchMock).toHaveBeenLastCalledWith('/api/v1/draw-update', {
      signal, cache: 'no-store', credentials: 'omit', redirect: 'error',
    })
  }
  expect(fetchMock).toHaveBeenCalledTimes(5)
})

it('更新状态无效时不能声称已核实', async () => {
  for (const change of [
    { generation: -1 }, { generation: 0, status: 'ok' }, { latest_code: 'invalid' }, { status: 'constructor' }, { checked_at: 'invalid' },
    { verified_count: -1 }, { sources: ['广西福彩', '广西福彩'] }, { issues: [{}] },
  ]) {
    fetchMock.mockResolvedValueOnce(Response.json({ ...update, ...change }))
    await expect(readDrawUpdate(signal)).rejects.toThrow()
  }
})

it('首次启动时可读取未发布的等待状态', async () => {
  const empty = { ...update, generation: 0, checked_at: null }
  fetchMock.mockResolvedValueOnce(Response.json(empty))
  expect(await readDrawUpdate(signal)).toEqual(empty)
})

it('个人助手只展示与当前快照相符的统计', async () => {
  const quota = { limit: null, remaining: null, pending: 0, enabled: true, budget_available: true,
    resets_at: now, request_id: crypto.randomUUID() }
  const draw = { code: '2026143', date: '2026-12-13', previousCode: null, resultState: 'verified' as const,
    reds: [1, 2, 3, 4, 5, 6], blue: 16 }
  const statistics = { sample_size: 1, red_counts: Array.from({ length: 33 }, (_, i) => Number(i < 6)),
    blue_counts: [...Array(15).fill(0), 1] }
  const ctx = { issue: '2026144', generation: 2, fromIssue: draw.code, toIssue: draw.code, draft: createHistory().present }
  const analyze = (source: 'sample' | 'snapshot') => requestSuggestion(ctx, 0, 'analyze', { quota }, 0, [draw], signal,
    async input => ({ result: { ...input, request_id: crypto.randomUUID(), source, statistics, candidate: null,
      reference: null, explanation: '', simulated: true } }))
  await expect(analyze('snapshot')).resolves.toMatchObject({ statistics })
  await expect(analyze('sample')).rejects.toThrow('未能核实')
  expect(fetchMock).not.toHaveBeenCalled()
})
