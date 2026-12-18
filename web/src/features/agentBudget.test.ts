import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createHistory } from '../domain/picker'
import { liveQuestionRows } from '../domain/liveAnalysis'
import { AgentBudgetDetails } from './AgentBudgetDetails'
import { budgetWarning, modes, preview, yuan, type AgentMode, type Spending } from './agentBudget'
import { checkedQuota, providerError, quotaBlock, quotaLabel, requestSuggestion, type Quota } from './assistantTrialApi'
import { openConversation, sendTurn } from './conversationApi'
import { DeepSeekConsent } from './DeepSeekConsent'

vi.hoisted(() => vi.stubEnv('MODE', 'live'))

const spending: Spending = {
  day_limit: 2000000, day_remaining: 2000000, day_estimated: 0, day_held: 0, day_attempts: 0,
  month_limit: 30000000, month_remaining: 30000000, month_estimated: 0, month_held: 0, month_attempts: 0,
  legacy_attempts: 50, legacy_estimated: 10000, legacy_held: 0, pending: 0,
}
const quota: Quota = {
  request_id: crypto.randomUUID(), limit: null, remaining: null, pending: 0, spending,
  resets_at: '2026-12-19T00:00:00+08:00', enabled: true, budget_available: true, provider: 'deepseek',
}
const draw = {
  code: '2026143', date: '2026-12-13', previousCode: null, resultState: 'verified' as const,
  reds: [1, 2, 3, 4, 5, 6], blue: 16,
}
const ctx = { issue: '2026144', generation: 2, fromIssue: draw.code, toIssue: draw.code, draft: createHistory().present }
const request = {
  issue: ctx.issue, generation: ctx.generation, from_issue: draw.code, to_issue: draw.code,
  action: 'ask' as const, draft_version: 1,
}
const result = {
  ...request, source: 'snapshot' as const, simulated: false, candidate: null, explanation: '回答'.repeat(1000),
  statistics: { sample_size: 1, red_counts: Array.from({ length: 33 }, (_, i) => Number(i < 6)),
    blue_counts: [...Array(15).fill(0), 1] },
}
const question = '分析'.repeat(1000)
const controller = new AbortController()
const fetchMock = vi.fn<typeof fetch>()
const csrf = 'a'.repeat(64)

function response(data: object) {
  const id = crypto.randomUUID()
  return Response.json({ request_id: id, ...data }, { headers: { 'X-Request-ID': id, 'Cache-Control': 'no-store' } })
}
beforeEach(() => {
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('fetch', fetchMock.mockReset())
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('真实个人版展示微元精度，保留满 50 次的旧记录，并独立核对每日、每月已用和冻结金额', () => {
  expect(quotaLabel(checkedQuota(quota))).toBe('今日余 ¥2.00')
  expect(yuan(10)).toBe('¥0.00001')
  expect(yuan(1600000)).toBe('¥1.60')
  expect(budgetWarning(spending)).toBe('')
  const held = { ...spending, month_held: 8192, day_held: 8192, legacy_held: 8192, pending: 1,
    day_remaining: 400000, day_estimated: 1591808, month_remaining: 6000000, month_estimated: 23991808 }
  expect(budgetWarning(checkedQuota({ ...quota, spending: held }).spending!)).toContain('今日和本月')
  const html = renderToStaticMarkup(createElement(AgentBudgetDetails, {
    spending: held, mode: 'smart', change: vi.fn(), stop: vi.fn(), busy: true,
  }))
  for (const label of ['停止等待', '预算详情', '¥0.008192', '旧版共 50 次', '1 次费用待核实', '深度分析']) {
    expect(html).toContain(label)
  }
})

it('拒绝旧试用余量混用、模拟模式、错误冻结金额、跨期矛盾和异常可用标识', () => {
  for (const invalid of [
    { ...quota, lifetime_remaining: 50 }, { ...quota, provider: null }, { ...quota, limit: 3 },
    ...[{ month_attempts: 0, day_attempts: 1 }, { pending: 0.5 }, { day_limit: -1 }, { day_held: 1 },
      { month_remaining: NaN }, { legacy_held: 1 }, { day_limit: 10, day_remaining: 10 }]
      .map(change => ({ ...quota, spending: { ...spending, ...change } })),
  ]) expect(() => checkedQuota(invalid)).toThrow()
  expect(() => checkedQuota(quota, false)).toThrow()
})

it('任一余额不足即拦截相应模式，恰好等于预留金额时仍可用', () => {
  const monthly = (n: number) => checkedQuota({ ...quota, spending: {
    ...spending, month_remaining: n, month_estimated: spending.month_limit - n,
  } })
  expect(quotaBlock(monthly(16384), 'quick')).toBe('')
  expect(quotaBlock(monthly(32767))).toContain('智能模式预算不足')
  expect(quotaBlock(monthly(32768))).toBe('')
  expect(quotaBlock(monthly(57343), 'deep')).toContain('切换模式')
  expect(quotaBlock(monthly(57344), 'deep')).toBe('')
  expect(quotaBlock({ ...quota, budget_available: false })).toContain('预算详情')
})

it.each(['quick', 'smart', 'deep'] as const)('模式 %s 的预览、发送正文、答复与超时一致', async agentMode => {
  const html = renderToStaticMarkup(createElement(DeepSeekConsent, {
    instruction: { action: 'ask', label: question, draft: ctx.draft }, range: draw.code, verified: 1, rows: [draw],
    ordinary: false, withPreferences: false, allowDirect: true,
    onConfirm: vi.fn(), onCancel: vi.fn(), agentMode, spending,
  }))
  expect(html).toContain(preview(agentMode))
  expect(html).toContain('最多请求 1 次')
  expect(html).toContain(question)
  expect(html).not.toContain('50 次')
  expect(html.includes('开启思考')).toBe(agentMode === 'deep')
  expect(liveQuestionRows(question, [draw], [draw])).toEqual([draw])
  const timeout = vi.spyOn(window, 'setTimeout')
  fetchMock.mockResolvedValueOnce(response({ conversation: null, result }))
  const answer = await requestSuggestion(ctx, 1, 'ask', { quota, question, agentMode, consent: 'deepseek' },
    0, [draw], controller.signal, (input, signal) => sendTurn(csrf, { temporary: true, current: null }, input, signal))
  expect(timeout).toHaveBeenCalledWith(expect.any(Function), modes[agentMode].timeout)
  expect(answer.explanation).toBe(result.explanation)
  const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
  expect(body.suggestion).toMatchObject({ agent_mode: agentMode, question_consent: true, message: question,
    analysis_consent: true, provider_consent: 'deepseek' })
  expect(body.suggestion).not.toHaveProperty('spending')
  expect(fetchMock).toHaveBeenCalledTimes(1)
})

it('缺少确认、错用模式、长问题含隐私、额度不足、停止等待均不发送或重发', async () => {
  const suggest = vi.fn()
  const valid = { quota, question, agentMode: 'smart' as AgentMode, consent: 'deepseek' as const }
  for (const override of [
    { agentMode: undefined }, { consent: undefined }, { question: question + '字' }, { question: question.slice(2) + '密码' },
    { agentMode: 'other' as AgentMode }, { quota: { ...quota, spending: null, lifetime_remaining: 10 } },
    { quota: { ...quota, spending: { ...spending, day_remaining: 20000, day_limit: 20000 } } },
  ]) {
    await expect(requestSuggestion(ctx, 1, 'ask', { ...valid, ...override }, 0, [draw], controller.signal, suggest)).rejects.toThrow()
  }
  await expect(requestSuggestion(ctx, 1, 'ask', valid, 0, [draw], AbortSignal.abort(), suggest)).rejects.toThrow()
  expect(suggest).not.toHaveBeenCalled()
  expect(providerError('BUDGET_EXHAUSTED', 'quick')).toContain('预算详情')
  expect(providerError('INPUT_LIMIT', 'smart')).toContain('深度分析')
  expect(fetchMock).not.toHaveBeenCalled()
})

it('普通会话可恢复长答复，但不接受外发配置、超长答复和敏感内容', async () => {
  const conversation = { id: crypto.randomUUID(), title: '提问', version: 1, updated_at: '2026-12-18T08:00:00Z' }
  const suggestion = { ...request, message: '', draft: ctx.draft }
  const turn = { suggestion, result, version: 1, label: '自然语言提问' }
  const read = (data: object) => {
    fetchMock.mockResolvedValueOnce(response({ conversation, turns: [{ ...turn, ...data }], next_before: null }))
    return openConversation(csrf, conversation, controller.signal)
  }
  expect((await read({})).archived[0].answer).toBe(result.explanation)
  await expect(read({ suggestion: { ...suggestion, agent_mode: 'deep' } })).rejects.toThrow()
  await expect(read({ result: { ...result, explanation: result.explanation + '字' } })).rejects.toThrow()
  await expect(read({ result: { ...result, explanation: '提供密码' } })).rejects.toThrow()
})
