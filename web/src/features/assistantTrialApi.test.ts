import { afterEach, expect, it, vi } from 'vitest'
import { completionRequest, quotaBlock, readQuota, simulate, TrialError, type Quota } from './assistantTrialApi'

const quota: Quota = {
  request_id: crypto.randomUUID(), limit: 3, remaining: 2, pending: 1,
  resets_at: '2026-12-15T00:00:00+08:00', enabled: true, budget_available: true,
}
const draft = {
  pick: { reds: [2, 9], blue: 7 }, locked: { reds: [9], blue: null },
  excluded: { reds: [4], blues: [2] }, origin: 'manual' as const, id: 'private-local-draft',
}
const input = completionRequest({
  issue: '2026142', generation: 1, fromIssue: '2026132', toIssue: '2026141', draft,
}, 5)
const candidate = { reds: [1, 2, 3, 5, 8, 9], blue: 7 }
const reply = { ...input, source: 'sample', simulated: true, candidate }
const { signal } = new AbortController()
afterEach(() => { vi.unstubAllGlobals() })

it('A15 同源查询先建立游客身份，不缓存次数，待核实次数已经从剩余次数中减去', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json(quota))
  vi.stubGlobal('fetch', fetch)
  expect(await readQuota(signal)).toEqual(quota)
  expect(fetch).toHaveBeenCalledWith('/api/v1/assistant/quota',
    { signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store' })
  expect(quotaBlock(quota)).toBe('')
  expect(quotaBlock({ ...quota, remaining: 0 })).toMatch(/暂无可用/)
  expect(quotaBlock({ ...quota, remaining: 0, pending: 0 })).toMatch(/已用完/)
  expect(quotaBlock({ ...quota, budget_available: false })).toMatch(/预算不足/)
  expect(quotaBlock({ ...quota, enabled: false })).toMatch(/暂停/)
  expect(quotaBlock(null)).toMatch(/刷新额度/)
})

it.each([
  { remaining: -1 }, { remaining: 3 }, { remaining: 1.5 }, { limit: null }, { pending: -1 },
  { resets_at: '2026-12-15' }, { budget_available: 1 }, { enabled: 'false' },
])('拒绝无法核实的额度 %j', async override => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ ...quota, ...override })))
  await expect(readQuota(signal)).rejects.toThrow()
})

it('只发送当前范围和可见选号规则，每次主动请求使用独立编号', async () => {
  const fetch = vi.fn(async (_url: string, _options: RequestInit) => Response.json(reply))
  vi.stubGlobal('fetch', fetch)
  expect(await simulate(input, signal)).toEqual(candidate)
  expect(await simulate(input, signal)).toEqual(candidate)
  const ids = fetch.mock.calls.map(([url, options]) => {
    expect(url).toBe('/api/v1/assistant/suggest')
    expect(options).toMatchObject({ method: 'POST', credentials: 'same-origin', redirect: 'error', signal })
    expect(JSON.parse(options.body as string)).toStrictEqual({
      issue: '2026142', generation: 1, from_issue: '2026132', to_issue: '2026141',
      action: 'complete', draft_version: 5, message: '',
      draft: { pick: draft.pick, locked: draft.locked, excluded: draft.excluded },
    })
    const id = new Headers(options.headers).get('Idempotency-Key')
    expect(id).toMatch(/^[a-f0-9-]{36}$/)
    return id
  })
  expect(new Set(ids).size).toBe(2)
})

it.each([
  { issue: '2026143' }, { generation: 2 }, { from_issue: '2026133' }, { to_issue: '2026140' },
  { draft_version: 6 }, { action: 'suggest' }, { source: 'snapshot' }, { simulated: false },
  { candidate: null }, { candidate: { ...candidate, blue: 2 } },
  ...[[1, 2, 3], [1, 2, 3, 4, 8, 9], [1, 2, 3, 5, 8, 10], [1, 2, 3, 5, 9, 9],
    [1, 2, 3, 5, 9, 8], [1, 2, 3, 5, 9, 34]].map(reds => ({ candidate: { ...candidate, reds } })),
])('错期、旧草稿、超范围或违反选号规则的结果不展示 %j', async override => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ ...reply, ...override })))
  await expect(simulate(input, signal)).rejects.toThrow(TrialError)
})

it('服务端拒绝和网络中断都不触发自动重发', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(
    { error: { code: 'REQUEST_UNCERTAIN', message: '结果待核实' } }, { status: 409 }))
    .mockRejectedValueOnce(new TypeError('offline'))
  vi.stubGlobal('fetch', fetch)
  await expect(simulate(input, signal)).rejects.toThrow('结果待核实')
  expect(fetch).toHaveBeenCalledTimes(1)
  await expect(simulate(input, signal)).rejects.toThrow(TypeError)
  expect(fetch).toHaveBeenCalledTimes(2)
})
