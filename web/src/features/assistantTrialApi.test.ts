import { afterEach, expect, it, vi } from 'vitest'
import type { Draw } from '../domain/draw'
import { checkedQuota, quotaBlock, quotaLabel, readQuota, requestSuggestion, TrialError, type Quota } from './assistantTrialApi'

const quota: Quota = {
  request_id: crypto.randomUUID(), limit: 3, remaining: 2, pending: 1,
  resets_at: '2026-12-15T00:00:00+08:00', enabled: true, budget_available: true,
}
const draft = {
  pick: { reds: [2, 9], blue: 7 }, locked: { reds: [9], blue: null },
  excluded: { reds: [4], blues: [2] }, origin: 'manual' as const, id: 'private-local-draft',
}
const ctx = {
  issue: '2026142', generation: 1, fromIssue: '2026132', toIssue: '2026141', draft,
}
const candidate = { reds: [1, 2, 3, 5, 8, 9], blue: 7 }
const draw: Draw = {
  code: ctx.fromIssue, date: '2026-11-20', previousCode: null, resultState: 'verified',
  reds: [1, 2, 10, 15, 24, 33], blue: 16,
}
const history: Draw[] = [
  draw,
  { ...draw, code: '2026133', previousCode: ctx.fromIssue, resultState: 'review' },
  { ...draw, code: ctx.toIssue, previousCode: '2026133', resultState: 'pending' },
]
const statistics = {
  sample_size: 1, red_counts: Array.from({ length: 33 }, (_, i) => Number(draw.reds.includes(i + 1))),
  blue_counts: [...Array(15).fill(0), 1],
}
const reply = {
  issue: ctx.issue, generation: ctx.generation, from_issue: ctx.fromIssue, to_issue: ctx.toIssue,
  draft_version: 5, action: 'complete', source: 'sample', simulated: true, candidate,
  request_id: crypto.randomUUID(), statistics, explanation: '恶意说明不应展示',
}
const { signal } = new AbortController()
const send = () => requestSuggestion(ctx, 5, 'complete', { quota }, 2, history, signal)
afterEach(() => { vi.unstubAllGlobals() })

const unlimited = { ...quota, remaining: null, limit: null }
const paid = { ...unlimited, provider: 'deepseek' as const, lifetime_remaining: 9 }

it('个人版没有每日上限，外部剩余次数单独核对，零次或停用仍拦截', () => {
  expect(quotaLabel(checkedQuota(unlimited, true))).toBe('每日不限次')
  expect(quotaBlock(checkedQuota(unlimited, true))).toBe('')
  expect(quotaLabel(checkedQuota(paid, true))).toBe('总余量 9 次')
  expect(quotaBlock(checkedQuota(paid, true))).toBe('')
  expect(quotaBlock(checkedQuota({ ...paid, lifetime_remaining: 0, budget_available: false }, true))).toContain('50 次')
  expect(quotaBlock(checkedQuota({ ...paid, budget_available: false }, true))).toContain('总额度')
  expect(quotaBlock(checkedQuota({ ...unlimited, enabled: false }, true))).toContain('暂停')
  expect(quotaLabel(checkedQuota(quota, false))).toBe('今日剩余 2 次')
  expect(() => checkedQuota(paid, false)).toThrow()
  expect(() => checkedQuota(unlimited, false)).toThrow()
  expect(() => checkedQuota(quota, true)).toThrow()
})

it.each([
  { lifetime_remaining: undefined }, { lifetime_remaining: null }, { lifetime_remaining: 51 },
  { lifetime_remaining: 0 }, { lifetime_remaining: -1 }, { lifetime_remaining: 0.5 },
  { provider: null }, { pending: -1 }, { remaining: 0 }, { limit: 20 },
])('个人版拒绝错误的余量 %j', override => {
  expect(() => checkedQuota({ ...paid, ...override }, true)).toThrow()
})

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
  { provider: 'other' }, { provider: '' }, { provider: true },
])('拒绝无法核实的额度 %j', async override => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ ...quota, ...override })))
  await expect(readQuota(signal)).rejects.toThrow()
})

it('只发送当前范围和可见选号规则，每次主动请求使用独立编号', async () => {
  const fetch = vi.fn(async (_url: string, _options: RequestInit) => Response.json(reply))
  vi.stubGlobal('fetch', fetch)
  const response = await send()
  expect(response).toMatchObject({ ticket: candidate, statistics })
  expect(response.explanation).toContain('保留选中')
  expect(response.explanation).not.toContain(reply.explanation)
  expect(await send()).toEqual(response)
  const ids = fetch.mock.calls.map(([url, options]) => {
    expect(url).toBe('/api/v1/assistant/suggest')
    expect(options).toMatchObject({ method: 'POST', credentials: 'same-origin', redirect: 'error', signal })
    expect(JSON.parse(options.body as string)).toStrictEqual({
      issue: '2026142', generation: 1, from_issue: '2026132', to_issue: '2026141',
      action: 'complete', draft_version: 5, message: '', variant: 2,
      draft: { pick: draft.pick, locked: draft.locked, excluded: draft.excluded },
    })
    const id = new Headers(options.headers).get('Idempotency-Key')
    expect(id).toMatch(/^[a-f0-9-]{36}$/)
    return id
  })
  expect(new Set(ids).size).toBe(2)
})

it('另出一组时仅提交锁定和排除条件，允许更换未锁定球', async () => {
  const replacement = { reds: [1, 3, 5, 6, 8, 9], blue: 1 }
  const fetch = vi.fn(async (_url: string, _options: RequestInit) =>
    Response.json({ ...reply, candidate: replacement, action: 'suggest' }))
  vi.stubGlobal('fetch', fetch)
  const result = await requestSuggestion(ctx, 5, 'suggest', { quota }, 1, history, signal)
  expect(result.ticket).toEqual(replacement)
  expect(result.explanation).toContain('保留锁定')
  expect(JSON.parse(fetch.mock.calls[0][1].body as string).draft).toStrictEqual({
    pick: draft.locked, locked: draft.locked, excluded: draft.excluded,
  })
})

it.each([
  { reds: [1, 2, 3, 5, 6, 8], blue: 7 }, { ...candidate, blue: 2 }, { ...candidate, blue: 8 },
])('另出一组也必须同时遵守锁定与排除条件 %j', async replacement => {
  const locked = { ...draft.locked, blue: 7 }
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
    ...reply, action: 'suggest', candidate: replacement,
  })))
  await expect(requestSuggestion({ ...ctx, draft: { ...draft, locked } }, 5, 'suggest', { quota }, 0, history, signal))
    .rejects.toThrow(TrialError)
})

it('分析不提交选号和原始开奖，回复只使用当前可见范围内已核实的 49 球统计', async () => {
  const fetch = vi.fn(async (_url: string, _options: RequestInit) =>
    Response.json({ ...reply, candidate: null, action: 'analyze' }))
  vi.stubGlobal('fetch', fetch)
  const result = await requestSuggestion(ctx, 5, 'analyze', { quota }, 0, history, signal)
  expect(result).toMatchObject({ ticket: null, statistics })
  expect(result.explanation).toContain('1 期已核实开奖')
  expect(result.explanation).toContain('红球 01 开出 1 次，蓝球 16 开出 1 次')
  expect(result.explanation).not.toContain(reply.explanation)
  expect(JSON.parse(fetch.mock.calls[0][1].body as string)).toStrictEqual({
    issue: ctx.issue, generation: ctx.generation, from_issue: ctx.fromIssue, to_issue: ctx.toIssue,
    draft_version: 5, action: 'analyze', message: '', variant: 0, draft: null,
  })
})

it('分析回复拒绝夹带候选', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ ...reply, action: 'analyze' })))
  await expect(requestSuggestion(ctx, 5, 'analyze', { quota }, 0, history, signal)).rejects.toThrow(TrialError)
})

it('可见范围已变、没有已核实开奖可供分析或取消时均不发请求', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  await expect(requestSuggestion(ctx, 5, 'complete', { quota }, 0, history.slice(1), signal)).rejects.toThrow(/范围/)
  await expect(requestSuggestion(ctx, 5, 'analyze', { quota }, 0, history.map(row => ({ ...row, resultState: 'pending' })),
    signal)).rejects.toThrow(/暂无/)
  await expect(requestSuggestion(ctx, 5, 'suggest', { quota }, 0, history, AbortSignal.abort())).rejects.toThrow()
  expect(fetch).not.toHaveBeenCalled()
})

it.each([
  null, { ...statistics, sample_size: 2 }, { ...statistics, blue_counts: [...statistics.blue_counts].reverse() },
  { ...statistics, red_counts: [...statistics.red_counts].reverse() }, { ...statistics, blue_counts: [] },
  { ...statistics, red_counts: [true, ...statistics.red_counts.slice(1)] },
  { ...statistics, red_counts: [...statistics.red_counts, 0] },
])('样本数或任意一个号码的次数不符时拒绝整份回复 %j', async invalid => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ ...reply, statistics: invalid })))
  await expect(send()).rejects.toThrow(/统计/)
})

it.each([
  { issue: '2026143' }, { generation: 2 }, { from_issue: '2026133' }, { to_issue: '2026140' },
  { draft_version: 6 }, { action: 'suggest' }, { source: 'snapshot' }, { simulated: false },
  { candidate: null }, { candidate: { ...candidate, blue: 2 } }, { candidate: { ...candidate, blue: 6 } },
  { candidate: { ...candidate, confidence: 0.99 } },
  ...[[1, 2, 3], [1, 2, 3, 4, 8, 9], [1, 2, 3, 5, 8, 10], [1, 2, 3, 5, 9, 9],
    [1, 2, 3, 5, 9, 8], [1, 2, 3, 5, 9, 34]].map(reds => ({ candidate: { ...candidate, reds } })),
])('错期、旧草稿、超范围或违反选号规则的结果不展示 %j', async override => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ ...reply, ...override })))
  await expect(send()).rejects.toThrow(TrialError)
})

it('服务端拒绝和网络中断都不触发自动重发', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(
    { error: { code: 'REQUEST_UNCERTAIN', message: '结果待核实' } }, { status: 409 }))
    .mockRejectedValueOnce(new TypeError('offline'))
  vi.stubGlobal('fetch', fetch)
  await expect(send()).rejects.toThrow('结果待核实')
  expect(fetch).toHaveBeenCalledTimes(1)
  await expect(send()).rejects.toThrow(TypeError)
  expect(fetch).toHaveBeenCalledTimes(2)
})

const live = { ...quota, provider: 'deepseek' as const }
const approved = { quota: live, consent: 'deepseek' as const }
it('DeepSeek 仅接受本次额度匹配的授权，关闭、总额度耗尽或缺少确认时不发出请求', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  expect(quotaBlock({ ...live, budget_available: false })).toContain('不随每日次数重置')
  for (const attempt of [
    { quota: live }, { ...approved, quota }, { ...approved, quota: { ...quota, provider: null } },
    ...[{ enabled: false }, { budget_available: false }, { remaining: 0 }]
      .map(flags => ({ ...approved, quota: { ...live, ...flags } })),
  ]) {
    await expect(requestSuggestion(ctx, 5, 'complete', attempt, 0, history, signal)).rejects.toThrow(TrialError)
  }
  expect(fetch).not.toHaveBeenCalled()
})

it('真实模式的快捷操作只发送规范化指令，本次授权不能重复使用，不展示自由说明或模拟响应', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json(live))
    .mockResolvedValueOnce(Response.json({ ...reply, simulated: false }))
    .mockResolvedValueOnce(Response.json(reply))
  vi.stubGlobal('fetch', fetch)
  const status = await readQuota(signal)
  const received = await requestSuggestion(ctx, 5, 'complete', { quota: status, consent: 'deepseek' }, 3, history, signal)
  expect(received).toMatchObject({ simulated: false, ticket: candidate })
  expect(received.explanation).toContain('DeepSeek')
  expect(received.explanation).not.toMatch(/模拟|恶意/)
  expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toStrictEqual({
    issue: '2026142', generation: 1, from_issue: '2026132', to_issue: '2026141',
    action: 'complete', draft_version: 5, message: '', variant: 3, provider_consent: 'deepseek',
    draft: { pick: draft.pick, locked: draft.locked, excluded: draft.excluded },
  })
  await expect(requestSuggestion(ctx, 5, 'complete', { quota: status }, 4, history, signal)).rejects.toThrow(TrialError)
  expect(fetch).toHaveBeenCalledTimes(2)
  await expect(requestSuggestion(ctx, 5, 'complete', approved, 4, history, signal)).rejects.toThrow(TrialError)
  expect(fetch).toHaveBeenCalledTimes(3)
})

const question = '根据这段走势，生成一注并解释理由。'
const asked = { ...approved, question }
const answer = { ...reply, action: 'ask', simulated: false, explanation: '这组号码包含了你锁定的号码。' }

const reference = {
  issue: ctx.issue, generation: ctx.generation, from_issue: ctx.fromIssue, to_issue: ctx.toIssue,
  candidate, token: 'a'.repeat(64), answer: answer.explanation,
}
const edit = { color: 'red' as const, remove: 3, replace_with: 10 }
const contextId = crypto.randomUUID()
const changing = {
  ...approved, contextId, question: '把上一注红球03换成10', referenceConsent: true as const, follow: { reference, edit },
}
const changed = { reds: [1, 2, 5, 8, 9, 10], blue: 7 }

it('游客追问只传一次确认的上文和修改，校验新的候选和摘录', async () => {
  const explanation = '🔴'.repeat(94) + '  后续文字。'
  const next = { ...reference, candidate: changed, answer: '🔴'.repeat(94), token: 'b'.repeat(64) }
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ ...answer, candidate: changed, explanation, reference: next }))
  vi.stubGlobal('fetch', fetch)
  const result = await requestSuggestion(ctx, 5, 'ask', changing, 1, history, signal)
  expect(result).toMatchObject({ ticket: changed, explanation, reference: next })
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toStrictEqual({
    issue: ctx.issue, generation: ctx.generation, from_issue: ctx.fromIssue, to_issue: ctx.toIssue,
    action: 'ask', draft_version: 5, message: changing.question, variant: 1,
    provider_consent: 'deepseek', question_consent: true, reference_consent: true, reference, edit, context_id: contextId,
    draft: { pick: draft.locked, locked: draft.locked, excluded: draft.excluded },
  })
})

it('未确认、错期、额外字段、缺失游客会话或锁定冲突均不发请求', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  for (const override of [
    { contextId: undefined }, { contextId: 'invalid' }, { referenceConsent: undefined }, { follow: undefined },
    { follow: { reference: { ...reference, issue: '2026143' } } },
    { follow: { reference: { ...reference, extra: 'private' } } },
    { follow: { reference, edit: { ...edit, remove: 9 } } },
    { follow: { reference, edit: { ...edit, extra: 'private' } } },
  ]) {
    await expect(requestSuggestion(ctx, 5, 'ask', { ...changing, ...override }, 0, history, signal))
      .rejects.toThrow(TrialError)
  }
  expect(fetch).not.toHaveBeenCalled()
})

it.each([
  { candidate: null }, { candidate }, { candidate: { ...changed, blue: 6 } },
  { candidate: { ...changed, reds: [1, 2, 5, 6, 9, 10] } },
  { reference }, { reference: { ...reference, candidate: changed, answer: '与原文不符' } },
  { reference: { ...reference, candidate: changed, from_issue: '2026131' } },
])('追问拒绝错误的改单结果或错配的返回引用 %#', async invalid => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ ...answer, candidate: changed, ...invalid })))
  await expect(requestSuggestion(ctx, 5, 'ask', changing, 1, history, signal)).rejects.toThrow(TrialError)
})

it.each([candidate, null])('自由提问显示模型原文，可带已核实号码或只返回文字 %#', async selected => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ ...answer, candidate: selected }))
  vi.stubGlobal('fetch', fetch)
  const result = await requestSuggestion(ctx, 5, 'ask', asked, 3, history, signal)
  expect(result).toEqual({ ticket: selected, statistics, simulated: false, explanation: answer.explanation })
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toStrictEqual({
    issue: ctx.issue, generation: ctx.generation, from_issue: ctx.fromIssue, to_issue: ctx.toIssue,
    action: 'ask', draft_version: 5, message: question, variant: 3, provider_consent: 'deepseek', question_consent: true,
    draft: { pick: draft.locked, locked: draft.locked, excluded: draft.excluded },
  })
})

it('离线、无确认、问题有隐私风险或无样本时不发送，普通指令禁止携带原文', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  for (const attempt of [approved, { quota: live, question }, { quota, question },
    { ...approved, question: '密码' }, { ...approved, question: ' ' }]) {
    await expect(requestSuggestion(ctx, 5, 'ask', attempt, 0, history, signal)).rejects.toThrow(TrialError)
  }
  await expect(requestSuggestion(ctx, 5, 'suggest', asked, 0, history, signal)).rejects.toThrow(TrialError)
  const pending = history.map(row => ({ ...row, resultState: 'pending' as const }))
  await expect(requestSuggestion(ctx, 5, 'ask', asked, 0, pending, signal)).rejects.toThrow(/暂无/)
  expect(fetch).not.toHaveBeenCalled()
})

it.each([
  { explanation: '' }, { explanation: '<a>提示</a>' }, { explanation: '答'.repeat(321) },
  { explanation: null }, { simulated: true }, { candidate: { ...candidate, blue: 2 } },
  { candidate: { reds: [1, 2, 3, 5, 7, 8], blue: 7 } }, { statistics: { ...statistics, sample_size: 4 } },
])('拒绝缺失或非法的回答、号码和统计 %#', async invalid => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ ...answer, ...invalid })))
  await expect(requestSuggestion(ctx, 5, 'ask', asked, 0, history, signal)).rejects.toThrow(TrialError)
})

it.each([
  ['BUDGET_EXHAUSTED', /试用总额度/], ['ASSISTANT_DISABLED', /已暂停/],
  ['REFERENCE_UNAVAILABLE', /引用已失效/], ['INPUT_LIMIT', /缩短问题/],
  ['ASSISTANT_TIMEOUT', /避免重复发送/], ['UNKNOWN', /请先核实/],
] as const)('DeepSeek 失败 %s 不显示上游原文、不自动重发', async (code, expected) => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(
    { error: { code, message: '不应展示的原文' } }, { status: 503 }))
  vi.stubGlobal('fetch', fetch)
  await expect(requestSuggestion(ctx, 5, 'suggest', approved, 0, history, signal)).rejects.toThrow(expected)
  expect(fetch).toHaveBeenCalledTimes(1)
})
