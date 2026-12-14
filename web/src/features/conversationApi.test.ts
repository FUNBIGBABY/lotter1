import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { accountQuota, deleteConversation, listConversations, openConversation, sendTurn } from './conversationApi'
import { AccountError } from '../data/accountRequest'

const csrf = 'd'.repeat(64)
const item = { id: crypto.randomUUID(), title: '第 2026142 期 · 另选一组', version: 1, updated_at: '2026-12-14T08:00:00Z' }
const controller = new AbortController()
const signal = controller.signal
const context = {
  issue: '2026142', generation: 1, from_issue: '2026132', to_issue: '2026141',
  action: 'complete' as const, draft_version: 1,
}
const input = {
  ...context, variant: 0, message: '不应上传生日 2001-08-16', draft: {
    pick: { reds: [1, 2], blue: null }, locked: { reds: [1], blue: null }, excluded: { reds: [9], blues: [8] },
  },
}
const candidate = { reds: [1, 2, 3, 4, 5, 6], blue: 1 }
const statistics = {
  sample_size: 1, red_counts: Array.from({ length: 33 }, (_, i) => Number(i < 6)),
  blue_counts: [1, ...Array(15).fill(0)],
}
const result = { ...context, source: 'sample', simulated: true, candidate, statistics, explanation: '不可直接展示' }
const turn = { suggestion: { ...input, message: '' }, result, version: 1, label: '保留已选并补齐' }
const detail = { conversation: item, turns: [turn], next_before: null }
const mock = vi.fn<typeof fetch>()
function reply(data: object, status = 200) {
  const id = crypto.randomUUID()
  return Response.json({ request_id: id, ...data }, { status, headers: { 'X-Request-ID': id, 'Cache-Control': 'no-store' } })
}
beforeEach(() => {
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('fetch', mock.mockReset())
})
afterEach(() => vi.unstubAllGlobals())

it('临时请求不带会话引用或原始输入，拒绝返回持久会话的响应', async () => {
  mock.mockResolvedValueOnce(reply({ conversation: null, result })).mockResolvedValueOnce(reply({ conversation: item, result }))
  const send = () => sendTurn(csrf, { temporary: true, current: null }, input, signal)
  expect((await send()).conversation).toBeNull()
  await expect(send()).rejects.toThrow(AccountError)
  await expect(sendTurn(csrf, { temporary: true, current: item }, input, signal)).rejects.toThrow()
  expect(mock).toHaveBeenCalledTimes(2)
  const keys = mock.mock.calls.map(([path, init]) => {
    expect(path).toBe('/api/v1/me/conversations/suggest')
    expect(init).toMatchObject({ method: 'POST', cache: 'no-store', redirect: 'error', credentials: 'same-origin',
      headers: { 'X-CSRF-Token': csrf } })
    expect(JSON.parse(String(init!.body))).toEqual({ mode: 'temporary', conversation_id: null,
      base_version: 0, suggestion: turn.suggestion })
    return new Headers(init!.headers).get('Idempotency-Key')
  })
  expect(keys[0]).toBeTruthy()
  expect(keys[0]).not.toBe(keys[1])
})

it('普通续聊只接受同一会话的下一版本，拒绝串号或版本回退', async () => {
  for (const conversation of [null, item, { ...item, version: 2, id: crypto.randomUUID() }, { ...item, version: 2 }]) {
    mock.mockResolvedValueOnce(reply({ conversation, result }))
  }
  const send = () => sendTurn(csrf, { temporary: false, current: item }, input, signal)
  for (let i = 0; i < 3; i++) await expect(send()).rejects.toThrow(AccountError)
  expect((await send()).conversation?.version).toBe(2)
  expect(JSON.parse(String(mock.mock.calls[0][1]?.body))).toMatchObject({ conversation_id: item.id, base_version: 1 })
})

it('还原原期号码、当时的约束和历史次数，忽略自由说明', async () => {
  mock.mockResolvedValueOnce(reply(detail))
  const { archived } = await openConversation(csrf, item, signal)
  expect(archived[0]).toMatchObject({ archived: { issue: '2026142', generation: 1 },
    instruction: { draft: turn.suggestion.draft }, ticket: candidate })
  expect(archived[0].answer).not.toContain(result.explanation)
})

it.each([
  { conversation: { ...item, id: crypto.randomUUID() } }, { turns: [] }, { next_before: 1 },
  { turns: [{ ...turn, version: 2 }] },
  { turns: [{ ...turn, result: { ...result, generation: 2 } }] },
  { turns: [{ ...turn, result: { ...result, issue: '2026143' } }] },
  { turns: [{ ...turn, result: { ...result, candidate: { ...candidate, blue: 8 } } }] },
  { turns: [{ ...turn, result: { ...result, statistics: { ...statistics, sample_size: 2 } } }] },
])('拒绝错配、断页或无效号码的历史响应 %#', async change => {
  mock.mockResolvedValueOnce(reply({ ...detail, ...change }))
  await expect(openConversation(csrf, item, signal)).rejects.toThrow()
})

it('列表、分页、删除与额度均绑定当前会话，冲突不会静默重试', async () => {
  const latest = { ...item, version: 21 }
  mock.mockResolvedValueOnce(reply({ items: [latest], next_offset: null }))
    .mockResolvedValueOnce(reply({ ...detail, conversation: latest }))
    .mockResolvedValueOnce(reply({ error: { code: 'VERSION_CONFLICT' } }, 409))
    .mockResolvedValueOnce(reply({ id: item.id }))
    .mockResolvedValueOnce(reply({ limit: 2, remaining: 2, pending: 1, budget_available: true, enabled: true }))
  expect((await listConversations(csrf, 20, signal)).items).toEqual([latest])
  expect((await openConversation(csrf, latest, signal, 2)).archived).toHaveLength(1)
  await expect(deleteConversation(csrf, item, signal)).rejects.toThrow(/更新/)
  await deleteConversation(csrf, latest, signal)
  await expect(accountQuota(csrf, signal)).rejects.toThrow()
  expect(mock.mock.calls.map(([url, init]) => {
    expect(new Headers(init?.headers).get('X-CSRF-Token')).toBe(csrf)
    return init?.method + ' ' + String(url).replace('/api/v1/me/conversations', '')
  })).toEqual(['GET ?offset=20', 'GET /' + item.id + '?before=2', 'DELETE /' + item.id + '?version=1',
    'DELETE /' + item.id + '?version=21', 'GET /quota'])
})

it('退出时中止在途操作，旧会话响应不能交给新账号', async () => {
  const session = new AbortController()
  mock.mockImplementationOnce(async () => {
    session.abort()
    return reply(detail)
  })
  await expect(openConversation(csrf, item, session.signal)).rejects.toMatchObject({ name: 'AbortError' })
})
