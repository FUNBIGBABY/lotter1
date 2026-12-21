import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { components } from '../data/api.generated'
import { createHistory } from '../domain/picker'
import { liveQuestionRows } from '../domain/liveAnalysis'
import { AgentBudgetDetails } from './AgentBudgetDetails'
import { budgetWarning, modes, preview, yuan, type AgentMode, type Spending } from './agentBudget'
import { checkedQuota, providerError, quotaBlock, quotaLabel, requestSuggestion, type Quota, type Suggest } from './assistantTrialApi'
import { openConversation, sendTurn } from './conversationApi'
import { DeepSeekConsent } from './DeepSeekConsent'
import { PlanConsent } from './PlanConsent'
import { SolveConsent } from './SolveConsent'
import { requestPlan } from './planApi'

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
const avoid = { task: 'avoid_previous' as const, previous: draw }
const candidate = { reds: [7, 8, 9, 10, 11, 16], blue: 1 }
const receipt: components['schemas']['ToolResult'] = {
  task: 'avoid_previous', ticket_ref: 'A', previous_issue: draw.code,
  requests: 2, fallback: false, tools: ['get_previous_draw', 'generate_ticket'],
}
const avoidAnswer = { ...result, candidate, tool_result: receipt, request_id: crypto.randomUUID() }
const authorize = {
  quota, consent: 'deepseek' as const, agentMode: 'smart' as const, question: '给我一注，避开上期', tool: avoid,
}

function response(data: object) {
  const id = crypto.randomUUID()
  return Response.json({ request_id: id, ...data }, { headers: { 'X-Request-ID': id, 'Cache-Control': 'no-store' } })
}
beforeEach(() => {
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('fetch', fetchMock.mockReset())
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it.each(['quick', 'smart', 'deep'] as const)('理解条件 · %s 首次只授权一次，快速模式不提供纠错', mode => {
  const prompt = (balance: Spending) => renderToStaticMarkup(createElement(PlanConsent, {
    message: '来两注，蓝球都不同', mode, localAvailable: false, spending: balance,
    onConfirm: vi.fn(), onCancel: vi.fn(),
  }))
  const html = prompt(spending)
  expect(html).toContain(preview(mode))
  expect(html).toContain('随原话一起交给 DeepSeek')
  expect(html).toContain('不附带聊天记录、试选、偏好、号码单或开奖数据')
  expect(html).toContain('指出未核实的原话')
  expect(html.includes('data-testid="plan-repair"')).toBe(mode !== 'quick')
  expect(html).not.toContain('checked')
  if (mode !== 'quick') {
    const monthly = (n: number) => ({ ...spending, month_remaining: n, month_estimated: spending.month_limit - n })
    expect(prompt(monthly(modes[mode].reserve * 2 - 1))).toContain('disabled')
    expect(prompt(monthly(modes[mode].reserve * 2))).not.toContain('disabled')
    expect(preview(mode, true)).toContain('最多请求 2 次')
    expect(preview(mode, true)).toContain(yuan(modes[mode].reserve * 2))
  }
})

it.each([true, false])('纠错开关 %s 只改变当次理解授权，网页只发一次且不附带预算或对话', async repair => {
  const message = '两注，蓝球不同'
  fetchMock.mockResolvedValueOnce(response({}))
  await requestPlan(csrf, message, 'smart', controller.signal, repair, spending)
  expect(fetchMock).toHaveBeenCalledTimes(1)
  const [path, options] = fetchMock.mock.calls[0]
  expect(path).toBe('/api/v1/me/conversations/plan')
  expect(JSON.parse(String(options?.body))).toEqual({
    message, agent_mode: 'smart', provider_consent: 'deepseek', plan_consent: true,
    include_workflow: true, include_review: true, include_gaps: true, include_failure: true,
    ...(repair && { repair_consent: true }),
  })
})

it.each(['只在本机处理，帮我选两注，每注三个奇数。', '只查最近20期红球08开过几次，别给我选号。',
  '来一注，锁定07，球色还没决定。', '把上次推荐的第二注蓝球换成13。'])(
  '规划请求边界复核禁止外发、只读、待定及历史引用 %s', async message => {
    for (const repair of [true, false]) {
      await expect(requestPlan(csrf, message, 'smart', controller.signal, repair, spending)).rejects.toThrow()
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

it('首次理解也要有足额预留和有效授权，停止后不启动', async () => {
  const text = '来两注，蓝球别撞车'
  const day = modes.smart.reserve - 1
  const low = { ...spending, day_remaining: day, day_estimated: spending.day_limit - day,
    month_estimated: spending.day_limit - day, month_remaining: spending.month_limit - spending.day_limit + day }
  await expect(requestPlan(csrf, text, 'smart', controller.signal, false, low)).rejects.toThrow()
  await expect(requestPlan(csrf, text, 'smart', AbortSignal.abort(), false, spending)).rejects.toThrow()
  expect(fetchMock).not.toHaveBeenCalled()
})

it('理解接口无法核实时提示保留输入和核对费用，不猜测缺失条件或付费次数', async () => {
  const id = crypto.randomUUID()
  fetchMock.mockResolvedValueOnce(Response.json({
    request_id: id, error: { code: 'INVALID_SUGGESTION', message: '不应展示的内容' },
  }, { status: 502, headers: { 'X-Request-ID': id, 'Cache-Control': 'no-store' } }))
  await expect(requestPlan(csrf, '来两注，蓝球不同', 'smart', controller.signal, true, spending))
    .rejects.toThrow(/^未能核实 AI 整理的条件，未生成号码。输入已保留，请核对本次费用。$/)
  expect(fetchMock).toHaveBeenCalledTimes(1)
})

it('本机计划按已确认的步骤和有效样本展示，不添加新的付费入口', () => {
  const html = renderToStaticMarkup(createElement(SolveConsent, {
    instruction: { action: 'ask', label: '按近20期挑两注，避开上期，每注至少两个红球出现至少8次', draft: ctx.draft, localOnly: true,
      solve: { previous: draw, spec: { count: 2, rules: [
        { target: 0, kind: 'avoid_previous', values: [], soft: false },
        { target: 0, kind: 'frequency', values: [2, 8], soft: false },
      ] }, interpretation: { evidence: ['避开上期', '每注至少两个红球出现至少8次'], periods: 20,
        steps: ['sample', 'previous', 'frequency', 'solve', 'verify'] } } },
    range: draw.code, verified: 20, ordinary: true, mode: 'smart', onConfirm: vi.fn(), onCancel: vi.fn(),
  }))
  expect(html).toMatch(/本机执行计划 · 确认后开始.*取样 20 期.*避开上期.*按样本查红球频次.*生成 2 注.*逐项核验（共 2 项）/)
  expect(html).not.toMatch(/已取样|已核验|开奖统计不参与筛选/)
  expect(html).toContain('本机生成')
  expect(html).not.toContain('checkbox')
})

it('纠错后只执行最终条件需要的步骤，没有历史要求时区分已有开奖统计和选号依据', () => {
  const html = renderToStaticMarkup(createElement(SolveConsent, {
    instruction: { action: 'ask', label: '两注，蓝球不同', draft: ctx.draft, localOnly: true, solve: {
      spec: { count: 2, rules: [{ target: 0, kind: 'distinct_blue', values: [], soft: false }] },
      interpretation: { corrected: 'scope', evidence: ['蓝球不同'], periods: null, steps: ['solve', 'verify'] },
    } },
    range: draw.code, verified: 1, ordinary: true, mode: 'smart', onConfirm: vi.fn(), onCancel: vi.fn(),
  }))
  expect(html).toMatch(/确认后开始.*生成 2 注.*逐项核验（共 1 项）/)
  expect(html).toContain('开奖统计不参与筛选')
  expect(html).not.toMatch(/已核验|取样|避开上期|查红球频次|使用当前走势图范围|checkbox/)
})

it.each([
  ['SOLVE_LIMIT', '无法同时满足', /达到上限.*可按原条件再试/],
  ['ASSISTANT_TIMEOUT', '必须条件有冲突', /响应超时.*结果待核实/],
  ['SOLVE_CONFLICT', '第 2 注没有可用蓝球。', /必须条件有冲突.*第 2 注没有可用蓝球/],
  ['SOLVE_CONFLICT', undefined, /必须条件有冲突.*每注和整组/],
] as const)('本机求解遇到 %s 时按原因停止，保留条件且不自动重试', async (code, message, hint) => {
  const id = crypto.randomUUID()
  fetchMock.mockResolvedValueOnce(Response.json({ request_id: id, error: { code, message } },
    { status: code === 'ASSISTANT_TIMEOUT' ? 504 : 409, headers: { 'X-Request-ID': id, 'Cache-Control': 'no-store' } }))
  const spec = { count: 2, rules: [{ kind: 'distinct_blue' as const, target: 0, values: [], soft: false }] }
  const solve = { spec, interpretation: { periods: null, evidence: ['两注蓝球不同'], corrected: 'target' as const } }
  const call = requestSuggestion(ctx, 1, 'ask', { quota, count: 2, solve }, 0, [draw], controller.signal,
    (input, signal) => sendTurn(csrf, { temporary: true, current: null }, input, signal))
  await expect(call).rejects.toThrow(hint)
  await expect(call).rejects.toThrow('这一步未调用模型')
  if (code !== 'SOLVE_CONFLICT') await expect(call).rejects.not.toThrow(/冲突|无法同时满足|无解/)
  expect(fetchMock).toHaveBeenCalledTimes(1)
  const { pick, locked, excluded } = ctx.draft
  expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).suggestion).toEqual({
    ...request, draft: { pick, locked, excluded }, message: '', variant: 0, count: 2, solve_spec: spec,
  })
})

it('缺少两次预算、快速模式、非布尔授权和已停止均不启动纠错任务', async () => {
  const submit = (mode: AgentMode, remaining?: Spending, repair = true, signal = controller.signal) =>
    requestPlan(csrf, '两注，蓝球不同', mode, signal, repair, remaining)
  await expect(submit('quick', spending)).rejects.toThrow()
  await expect(submit('smart')).rejects.toThrow()
  await expect(submit('smart', spending, 1 as unknown as boolean)).rejects.toThrow()
  await expect(submit('deep', spending, true, AbortSignal.abort())).rejects.toThrow()
  const day = modes.deep.reserve * 2 - 1
  await expect(submit('deep', { ...spending, day_remaining: day, day_estimated: spending.day_limit - day })).rejects.toThrow()
  expect(fetchMock).not.toHaveBeenCalled()
})

it.each([
  ['target', '注序'], ['measure', '奇偶、大小'], ['schema', '各项条件和原话是否一致'], ['scope', '开奖期数'],
  ['ball', '球色和球号'], ['evidence', '与原话是否一致'],
] as const)('纠错后的预览标明实际次数、核对重点 %s 和免费本机生成，不再提示重写', (corrected, focus) => {
  const html = renderToStaticMarkup(createElement(SolveConsent, {
    instruction: { action: 'ask', label: '两注，蓝球不同', draft: ctx.draft, localOnly: true, solve: {
      spec: { count: 2, rules: [{ target: 0, kind: 'distinct_blue', values: [], soft: false }] },
      interpretation: { corrected, evidence: ['蓝球不同'], periods: null },
    } },
    range: draw.code, verified: 1, ordinary: true, mode: 'smart', onConfirm: vi.fn(), onCancel: vi.fn(),
  }))
  for (const text of ['已请求 DeepSeek 2 次。已纠错，请重点核对', focus, '本机生成', '免费']) expect(html).toContain(text)
  expect(html).not.toMatch(/首次|未能|请写明|编辑原话/)
  expect(html).not.toContain('checkbox')
})

it.each(['quick', 'smart', 'deep'] as const)('工具预览 %s 显示最大发送范围、费用和次数，不能勾选直接发送', agentMode => {
  const html = renderToStaticMarkup(createElement(DeepSeekConsent, {
    instruction: { action: 'ask', label: authorize.question, draft: ctx.draft, tool: avoid },
    range: draw.code, verified: 1, rows: [draw], ordinary: false, withPreferences: false, allowDirect: true,
    onConfirm: vi.fn(), onCancel: vi.fn(), agentMode, spending,
  }))
  expect(html).toContain('避开上期 · 第 ' + draw.code + ' 期')
  expect(html).toContain('本机按球色排除')
  expect(html).not.toContain('checkbox')
  if (agentMode === 'quick') {
    expect(html).toContain('最多请求 1 次 · 预留 ¥0.016384')
    expect(html).toContain('本次工具结果只在本机处理')
    expect(html).not.toContain('第二次请求')
  } else {
    expect(html).toContain('最多请求 2 次 · 最多预留 ' + (agentMode === 'smart' ? '¥0.065536' : '¥0.114688'))
    expect(html).toContain('已核实的上期号码')
    expect(html).toContain('若后续预算不足')
    expect(html).not.toContain('不发送逐期开奖')
  }
})

it('一笔预留足够即可发送工具任务，浏览器仅传授权名称，不上传本机开奖，不替模型重试', async () => {
  const one = { ...spending, month_remaining: 32768, month_estimated: spending.month_limit - 32768 }
  const local = { ...receipt, requests: 1, fallback: true, tools: ['generate_ticket'] }
  fetchMock.mockResolvedValueOnce(response({ conversation: null, result: { ...avoidAnswer, tool_result: local } }))
  const answer = await requestSuggestion(ctx, 1, 'ask', { ...authorize, quota: { ...quota, spending: one } },
    0, [draw], controller.signal, (input, signal) => sendTurn(csrf, { temporary: true, current: null }, input, signal))
  expect(answer.toolResult).toEqual(local)
  expect(answer.ticket).toEqual(candidate)
  const { suggestion } = JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
  expect(suggestion).toMatchObject({ agent_mode: 'smart', tool_task: 'avoid_previous', analysis_consent: true })
  expect(suggestion).not.toHaveProperty('previous')
  expect(suggestion).not.toHaveProperty('tool')
  expect(fetchMock).toHaveBeenCalledTimes(1)
})

it('验算同色重号、工具顺序、任务类型和请求次数，拒绝超出授权的结果', async () => {
  const run = (change: object, override = {}) => requestSuggestion(ctx, 1, 'ask', { ...authorize, ...override },
    0, [draw], controller.signal, async () => ({ result: { ...avoidAnswer, ...change } }))
  await expect(run({})).resolves.toMatchObject({ ticket: candidate, toolResult: receipt })
  for (const change of [
    { tool_result: null }, { candidate: null }, { candidate: { ...candidate, blue: draw.blue } },
    { candidate: { ...candidate, reds: [1, 7, 8, 9, 10, 11] } },
    ...[{ task: 'generate_ticket' }, { ticket_ref: 'B' }, { previous_issue: '2026142' }, { requests: 3 },
      { tools: ['get_ticket_facts'] }, { tools: ['generate_ticket', 'get_previous_draw'] }]
      .map(item => ({ tool_result: { ...receipt, ...item } })),
  ]) await expect(run(change)).rejects.toThrow('工具结果')
  await expect(run({}, { agentMode: 'quick' })).rejects.toThrow('工具结果')
  await expect(run({}, { tool: undefined })).rejects.toThrow('工具结果')
  const generated = { ...receipt, task: 'generate_ticket', previous_issue: null, tools: ['generate_ticket'] }
  await expect(run({ tool_result: generated }, { tool: { task: 'generate_ticket' }, question: '帮我随机生成一注' }))
    .resolves.toMatchObject({ ticket: candidate, toolResult: generated })
})

it('只读解释必须引用单注，不能换号，不为缺少授权、编辑、多注和冲突条件发请求', async () => {
  const approved = {
    ...authorize, tool: { task: 'explain_ticket' as const }, question: '为什么这么选？',
    follow: { reference: { issue: ctx.issue, generation: ctx.generation, from_issue: draw.code,
      to_issue: draw.code, candidate, answer: '之前的一注', token: 'a'.repeat(64) } }, referenceConsent: true as const,
  }
  const facts: typeof receipt = { ...receipt, task: 'explain_ticket', previous_issue: null, tools: ['get_ticket_facts'] }
  const valid = { ...avoidAnswer, candidate: null, tool_result: facts }
  const suggest = vi.fn<Suggest>()
  for (const auth of [
    { ...approved, referenceConsent: undefined }, { ...approved, follow: undefined }, { ...authorize, count: 2 },
    { ...authorize, follow: approved.follow, referenceConsent: true as const }, { ...authorize, agentMode: undefined },
    { ...approved, follow: { ...approved.follow, edit: { remove: 1, color: 'blue' as const } } },
  ]) await expect(requestSuggestion(ctx, 1, 'ask', auth, 0, [draw], controller.signal, suggest)).rejects.toThrow()
  const blocked = { ...ctx, draft: { ...ctx.draft, locked: { reds: [1], blue: null } } }
  await expect(requestSuggestion(blocked, 1, 'ask', authorize, 0, [draw], controller.signal, suggest)).rejects.toThrow('冲突')
  expect(suggest).not.toHaveBeenCalled()
  const run = () => requestSuggestion(ctx, 1, 'ask', approved, 0, [draw], controller.signal, suggest)
  suggest.mockResolvedValueOnce({ result: valid }).mockResolvedValueOnce({ result: { ...valid, candidate } })
  await expect(run()).resolves.toMatchObject({ ticket: null, toolResult: facts })
  await expect(run()).rejects.toThrow('工具结果')
})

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
  expect(providerError('INVALID_TICKET', 'smart')).toContain('号码格式')
  expect(providerError('INVALID_EXPLANATION', 'quick')).toContain('说明未通过核验')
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
  expect((await read({ result: avoidAnswer })).archived[0].toolResult).toEqual(receipt)
  await expect(read({ result: avoidAnswer, suggestion: { ...suggestion, tool_task: 'avoid_previous' } })).rejects.toThrow()
  await expect(read({ suggestion: { ...suggestion, agent_mode: 'deep' } })).rejects.toThrow()
  await expect(read({ result: { ...result, explanation: result.explanation + '字' } })).rejects.toThrow()
  await expect(read({ result: { ...result, explanation: '提供密码' } })).rejects.toThrow()
})
