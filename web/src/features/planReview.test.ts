import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Plan } from '../domain/planRecall'
import { validReference } from '../domain/assistantFollow'
import { checkedCard } from './assistantTrialApi'
import { readPlanTurns } from './conversationApi'
import { planRecords } from './PlanReview'

vi.hoisted(() => vi.stubEnv('MODE', 'live'))
const signal = new AbortController().signal
const csrf = 'a'.repeat(64)
const conversation = { id: crypto.randomUUID(), title: '对话', version: 21, updated_at: '2026-12-18T08:00:00Z' }
const candidate = { reds: [1, 2, 3, 4, 5, 6], blue: 7 }
const stats = { sample_size: 1, red_counts: Array.from({ length: 33 }, (_, i) => Number(i < 6)),
  blue_counts: Array.from({ length: 16 }, (_, i) => Number(i === 6)) }
const ctx = { issue: '2026146', generation: 1, from_issue: '2026145', to_issue: '2026145',
  action: 'ask' as const, draft_version: 1 }
const suggestion = { ...ctx, variant: 0, message: '', draft: {
  pick: { reds: [], blue: null }, locked: { reds: [], blue: null }, excluded: { reds: [], blues: [] },
} }
const makePlan = (): Plan => ({ set_id: crypto.randomUUID(), ticket_ids: [crypto.randomUUID()],
  revision: 1, parent_revision: null })
const plan = makePlan()
const answer = '为你选了一注参考号码。'
const result = { ...ctx, source: 'snapshot' as const, simulated: false, candidate, statistics: stats,
  explanation: answer, request_id: crypto.randomUUID(), plan }
const reference = { issue: ctx.issue, generation: ctx.generation, from_issue: ctx.from_issue,
  to_issue: ctx.to_issue, token: 'b'.repeat(64), answer, candidate, plan }
const fetchMock = vi.fn<typeof fetch>()
beforeEach(() => {
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('fetch', fetchMock.mockReset())
})
afterEach(() => vi.unstubAllGlobals())

it('找回避开上期的条件方案时按实际核验结果筛选', async () => {
  fetchMock.mockResolvedValueOnce(page(1, 1, 1))
  const [turn] = await readPlanTurns(csrf, { ...conversation, version: 1 }, signal)
  const spec = { count: 1, rules: [{ kind: 'avoid_previous' as const, target: 0, soft: true, values: [] }] }
  for (const met of [true, false]) {
    const solveResult = { spec, met: [met], requests: 0, fallback: false, previous_issue: ctx.to_issue, previous: candidate }
    expect(planRecords([{ ...turn, solveResult }], ctx.issue, 1)[0].avoidPrevious).toBe(met)
  }
})

function page(first: number, last: number, version = 21) {
  const id = crypto.randomUUID()
  const turns = Array.from({ length: last - first + 1 }, (_, i) => ({
    suggestion, version: first + i, label: '自然语言提问', result: { ...result, plan: makePlan() },
  }))
  return Response.json({ request_id: id, conversation: { ...conversation, version }, turns,
    next_before: first === 1 ? null : first }, { headers: { 'X-Request-ID': id, 'Cache-Control': 'no-store' } })
}

it('即使响应有合法号码，交付类型不符也不展示卡片', () => {
  expect(() => checkedCard({ ...suggestion, expected_output: 'analysis' }, result)).toThrow('确认的任务')
  expect(() => checkedCard({ ...suggestion, expected_output: 'ticket' },
    { ...result, candidate: null })).toThrow('确认的任务')
  expect(() => checkedCard({ ...suggestion, expected_output: 'ticket' },
    { ...result, candidates: [candidate] })).toThrow('确认的任务')
})

it('从当前会话按页加载，号码相同的旧方案仍各有组号', async () => {
  fetchMock.mockResolvedValueOnce(page(2, 21)).mockResolvedValueOnce(page(1, 1))
  const turns = await readPlanTurns(csrf, conversation, signal)
  const records = planRecords(turns, ctx.issue, ctx.generation)
  expect(records.map(r => r.group)).toEqual(Array.from({ length: 21 }, (_, i) => i + 1))
  expect(records[0].turn.archived?.version).toBe(1)
  expect(records[20].turn.archived?.version).toBe(21)
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    '/api/v1/me/conversations/' + conversation.id, '/api/v1/me/conversations/' + conversation.id + '?before=2',
  ])
  expect(fetchMock.mock.calls.every(([, init]) => init?.method === 'GET' && !init.body)).toBe(true)
})

it('分页前后版本不一致、会话已更新或主动停止时均不显示部分结果', async () => {
  fetchMock.mockResolvedValueOnce(page(2, 21)).mockResolvedValueOnce(page(1, 1, 22))
  await expect(readPlanTurns(csrf, conversation, signal)).rejects.toThrow('更新')
  fetchMock.mockResolvedValueOnce(page(3, 22, 22))
  await expect(readPlanTurns(csrf, conversation, signal)).rejects.toThrow('更新')
  await expect(readPlanTurns(csrf, conversation, AbortSignal.abort())).rejects.toThrow()
  expect(fetchMock).toHaveBeenCalledTimes(3)
})

it('引用必须与卡片一致，缺失身份或票序错乱时拒绝展示', () => {
  expect(validReference(reference, ctx.issue, ctx.generation)).toBe(true)
  expect(checkedCard(suggestion, { ...result, reference }).ticket).toEqual(candidate)
  for (const value of [
    { ...plan, set_id: crypto.randomUUID() }, { ...plan, ticket_ids: [plan.set_id] },
    { ...plan, ticket_ids: [] }, { ...plan, ticket_ids: [crypto.randomUUID()] },
    { ...plan, parent_revision: 1 }, { ...plan, revision: 0 },
  ]) {
    expect(() => checkedCard(suggestion, { ...result, reference, plan: value })).toThrow()
  }
  expect(() => checkedCard(suggestion, { ...result, reference, plan: null })).toThrow()
  expect(() => checkedCard(suggestion, { ...result, reference: { ...reference, plan: undefined } })).toThrow()
})

it('分支可以跳过同级版本，父版本缺失、重复或票号错位时停止回看', async () => {
  fetchMock.mockResolvedValueOnce(page(1, 1, 1))
  const [one] = await readPlanTurns(csrf, { ...conversation, version: 1 }, signal)
  const initial = { ...one, plan }
  const next = { ...one, plan: { ...plan, revision: 2, parent_revision: 1 } }
  const branch = { ...one, plan: { ...plan, revision: 3, parent_revision: 1 } }
  expect(planRecords([initial, next, branch], ctx.issue, 1).map(r => r.group)).toEqual([1, 1, 1])
  for (const invalid of [
    [next], [initial, initial], [initial, next, next], [initial, { ...next, plan: { ...next.plan, ticket_ids: [crypto.randomUUID()] } }],
    [initial, { ...initial, plan: { ...plan, set_id: crypto.randomUUID() } }],
  ]) expect(() => planRecords(invalid, ctx.issue, 1)).toThrow()
})
