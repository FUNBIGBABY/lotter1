import type { components } from '../data/api.generated'
import { assistantSource, live, personal } from '../trialModes'
import { instant } from '../data/drawApi'
import { editProblem, matchesEdit, validReference, type Follow } from '../domain/assistantFollow'
import { agentTextLimit, textProblem } from '../domain/assistantQuestion'
import { localOnly } from '../domain/assistantRequest'
import { batchSizes, insufficient } from '../domain/assistantBatch'
import { previousConflict, previousUnavailable, toolConflict, type ToolRequest } from '../domain/assistantTools'
import { countHits, digits } from '../domain/chart'
import { hasResult, type Draw } from '../domain/draw'
import { checkHistoryResult } from '../domain/historyCheck'
import { checkSolution } from '../domain/solveCheck'
import type { Instruction } from '../domain/assistantCommands'
import type { HistoryRequest } from '../domain/historyQuery'
import type { Draft } from '../domain/picker'
import { ticketKey, toTicket, type Ticket } from '../domain/tickets'
import { samePlan, validPlan } from '../domain/planIdentity'
import { available, modes, validSpending, yuan, type AgentMode } from './agentBudget'

type Api = components['schemas']
export type Quota = Api['AssistantQuota']
type Authorization = {
  quota: Quota; consent?: 'deepseek'; question?: string; contextId?: string
  follow?: Follow; referenceConsent?: true; count?: number; agentMode?: AgentMode; tool?: ToolRequest
  historyRequest?: HistoryRequest
  expectedOutput?: Instruction['expectedOutput']
  solve?: Instruction['solve']
}
export type AssistantAction = Api['SuggestionInput']['action']
export type TrialContext = {
  issue: string; generation: number; fromIssue: string; toIssue: string; draft: Draft
}
export class TrialError extends Error {}
export type Suggest = (input: Api['SuggestionInput'], signal: AbortSignal) =>
  Promise<{ result: Api['SuggestionResult']; note?: string }>

const base = '/api/v1/assistant/'
const options = { cache: 'no-store', credentials: 'same-origin', redirect: 'error' } as const

function count(n: number | null | undefined): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
}

export function checkedQuota(quota: Quota, local = personal) {
  const { limit, remaining, pending, enabled, budget_available, resets_at } = quota
  if (!count(pending) ||
    (quota.provider != null && quota.provider !== 'deepseek') ||
    typeof enabled !== 'boolean' || typeof budget_available !== 'boolean') throw new Error()
  if (quota.spending != null) {
    if (!live || !local || limit !== null || remaining !== null || quota.provider !== 'deepseek' ||
        quota.lifetime_remaining != null || !validSpending(quota.spending) ||
        (budget_available && available(quota.spending) < modes.quick.reserve)) throw new Error()
  } else if (local) {
    if (limit !== null || remaining !== null) throw new Error()
    const attempts = quota.lifetime_remaining
    if (quota.provider === 'deepseek') {
      if (!count(attempts) || attempts > 50 || (attempts === 0 && budget_available)) throw new Error()
    } else if (attempts != null) throw new Error()
  } else if (!count(limit) || !count(remaining) || remaining > Math.max(0, limit - pending)
    || quota.lifetime_remaining != null) throw new Error()
  instant(resets_at)
  return quota
}

export function quotaLabel(quota: Quota) {
  if (quota.spending) return '今日余 ' + yuan(quota.spending.day_remaining)
  if (quota.limit !== null) return '今日剩余 ' + quota.remaining + ' 次'
  return quota.provider === 'deepseek' ? '总余量 ' + quota.lifetime_remaining + ' 次' : '每日不限次'
}

export async function readQuota(signal: AbortSignal): Promise<Quota> {
  const read = async () => {
    const response = await fetch(base + 'quota', { ...options, signal })
    if (!response.ok) throw new Error()
    return checkedQuota(await response.json())
  }
  // The first read can set a guest cookie. Serialize it across newly opened tabs.
  return globalThis.navigator?.locks ? navigator.locks.request('shicai-assistant-quota', { signal }, read) : read()
}

export function quotaBlock(quota: Quota | null, mode: AgentMode = 'smart') {
  if (!quota) return live ? '未能核实预算，请刷新额度' : '未能核实次数，请刷新额度'
  if (!quota.enabled) return quota.spending ? '助手已暂停' : '助手试用已暂停'
  if (quota.spending) {
    const remaining = available(quota.spending)
    if (!quota.budget_available || remaining < modes.quick.reserve) return 'DeepSeek 预算不足或已暂停，请查看预算详情'
    return remaining < modes[mode].reserve ? modes[mode].label + '模式预算不足，请切换模式' : ''
  }
  if (quota.remaining === 0) return quota.pending ? '暂无可用次数' : '今日次数已用完'
  if (quota.lifetime_remaining === 0) return 'DeepSeek 累计 50 次已用完'
  if (!quota.budget_available) return quota.provider === 'deepseek'
    ? 'DeepSeek 试用总额度不足，不随每日次数重置' : '今日试用预算不足'
  return ''
}

function constraints(draft: Draft, action: AssistantAction): Api['SuggestionDraft'] | null {
  // Never serialize local identifiers. Only completion needs the unlocked balls.
  if (action === 'analyze') return null
  const { locked, excluded } = draft
  const required = action === 'complete' ? draft.pick : locked
  return {
    pick: { reds: [...required.reds], blue: required.blue },
    locked: { reds: [...locked.reds], blue: locked.blue },
    excluded: { reds: [...excluded.reds], blues: [...excluded.blues] },
  }
}

function matchesNumbers(received: number[], expected: readonly number[]) {
  return Array.isArray(received) && received.length === expected.length &&
    expected.every((n, i) => received[i] === n)
}

function verifyCandidate(candidate: Api['Candidate'] | null, draft: Api['SuggestionDraft'] | null): Ticket | null {
  if (!draft && candidate === null) return null
  const ticket = candidate && toTicket(candidate)
  if (!draft || !candidate || !ticket || Object.keys(candidate).length !== 2 ||
    !matchesNumbers(candidate.reds, ticket.reds) ||
    !draft.pick.reds.every(n => ticket.reds.includes(n)) ||
    (draft.pick.blue !== null && draft.pick.blue !== ticket.blue) ||
    ticket.reds.some(n => draft.excluded.reds.includes(n)) || draft.excluded.blues.includes(ticket.blue)) {
    throw new TrialError('未能核实本次组合，已停止展示。')
  }
  return ticket
}

function explain(input: Api['SuggestionInput'], stats: Api['DrawFrequencies'], simulated: boolean) {
  const caution = '开奖具有随机性，历史次数不代表未来概率。'
  if (!input.draft) {
    const top = (counts: number[]) => {
      const n = Math.max(...counts)
      return digits(counts.indexOf(n) + 1) + ' 开出 ' + n + ' 次'
    }
    return '所选范围内有 ' + stats.sample_size + ' 期已核实开奖。红球 ' + top(stats.red_counts) +
      '，蓝球 ' + top(stats.blue_counts) + '。' + caution
  }
  const { pick } = input.draft
  const kept = pick.reds.length + Number(pick.blue !== null)
  if (!simulated) {
    return 'DeepSeek 组合保留' + (input.action === 'complete' ? '已选号码' : '锁定号码') + '，避开排除号码。' + caution
  }
  if (!kept) return '其余号码按固定规则模拟生成。'
  const source = input.action === 'complete' ? '保留选中' : '保留锁定'
  return source + '的 ' + kept + ' 个号码，模拟补齐 ' + (7 - kept) + ' 个。'
}

export function validFollow(input: Api['SuggestionInput']) {
  const { reference, edit, reference_consent, draft } = input
  if (input.expected_output != null && (!live || !input.agent_mode || input.action !== 'ask' ||
    !['ticket', 'analysis'].includes(input.expected_output) || input.count != null || input.solve_spec != null ||
    input.tool_task != null || input.history_query != null || reference != null || edit != null)) return false
  if (input.solve_spec != null && (!live || input.action !== 'ask' || !draft || input.tool_task != null ||
      input.history_query != null || reference != null || edit != null || input.solve_spec.count !== (input.count ?? 1) ||
      (input.agent_mode ? input.provider_consent !== 'deepseek' || !input.question_consent || !input.analysis_consent :
        input.provider_consent != null || input.question_consent != null || input.analysis_consent != null ||
        input.message !== '' || input.context_id != null))) return false
  if (input.history_query != null && (!live || !input.agent_mode || input.action !== 'ask' || !draft ||
      input.provider_consent !== 'deepseek' || !input.question_consent || !input.analysis_consent ||
      input.tool_task != null || input.count != null || edit != null || reference != null ||
      draft.locked.reds.length || draft.locked.blue != null || draft.excluded.reds.length || draft.excluded.blues.length)) return false
  if (input.tool_task != null && (!live || !input.agent_mode || input.action !== 'ask' || !draft ||
      !['avoid_previous', 'explain_ticket', 'generate_ticket'].includes(input.tool_task) ||
      input.provider_consent !== 'deepseek' || !input.question_consent || !input.analysis_consent ||
      input.count != null || edit != null || (input.tool_task === 'explain_ticket' ? !reference?.candidate : reference != null))) return false
  if (input.count != null && (!batchSizes.includes(input.count) || input.action === 'analyze' || reference != null)) return false
  if (input.context_id != null && (input.provider_consent !== 'deepseek' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(input.context_id))) return false
  if (reference == null) return reference_consent == null && edit == null
  return input.action === 'ask' && input.provider_consent === 'deepseek' && input.question_consent === true &&
    reference_consent === true && validReference(reference, input.issue, input.generation) &&
    !!draft && (edit == null || !editProblem(reference.candidate, edit, draft))
}

// The consent is deliberately absent from archived inputs. A new answer must
// match the precise operation and previous draw shown in the confirmation.
function validToolResult(input: Api['SuggestionInput'], result: Api['SuggestionResult'], tool?: ToolRequest) {
  const { tool_result: receipt, candidate } = result
  if (receipt == null) return input.tool_task == null && !tool
  const archived = input.agent_mode == null && input.provider_consent == null && input.message === ''
  if (!live || result.simulated || result.source !== 'snapshot' || input.action !== 'ask' ||
      input.count != null || result.candidates != null || receipt.ticket_ref !== 'A' ||
      !Array.isArray(receipt.tools) || typeof receipt.fallback !== 'boolean' ||
      ![1, 2].includes(receipt.requests) || (input.agent_mode === 'quick' && receipt.requests !== 1) ||
      (archived ? input.tool_task != null || !!tool :
        !input.agent_mode || !tool || tool.task !== input.tool_task || receipt.task !== input.tool_task)) return false
  const { tools, previous_issue: previous } = receipt
  if (receipt.task === 'explain_ticket') {
    return candidate === null && previous == null && tools.length === 1 && tools[0] === 'get_ticket_facts'
  }
  if (!candidate || !Array.isArray(candidate.reds) || tools.at(-1) !== 'generate_ticket') return false
  if (receipt.task === 'generate_ticket') return previous == null && tools.length === 1
  if (receipt.task !== 'avoid_previous' || typeof previous !== 'string' || !/^\d+$/.test(previous) ||
      !(tools.length === 1 || (tools.length === 2 && tools[0] === 'get_previous_draw'))) return false
  return archived || (tool?.task === 'avoid_previous' && previous === tool.previous.code &&
    candidate.blue !== tool.previous.blue && !candidate.reds.some(n => tool.previous.reds.includes(n)))
}

// Archived and live cards share the same checks. Only an ask reply can
// supply prose, and prose is never parsed into a ticket or an operation.
export function checkedCard(input: Api['SuggestionInput'], result: Api['SuggestionResult'], tool?: ToolRequest,
  historyRequest?: HistoryRequest, solve?: Instruction['solve']) {
  if (!validToolResult(input, result, tool)) throw new TrialError('工具结果与本次授权或号码条件不符，已停止展示。')
  const { draft, edit } = input
  const { candidate, candidates, explanation, simulated, reference, plan } = result
  if (input.expected_output && (candidates != null || (input.expected_output === 'ticket') !== !!candidate)) {
    throw new TrialError('回复与确认的任务不符，未展示结果。')
  }
  const solution = result.solve_result
  if (solution != null || input.solve_spec != null || solve) {
    if (!solution || !live || simulated || result.source !== 'snapshot' || input.action !== 'ask' ||
        result.tool_result != null || result.history_result != null || input.reference != null || input.edit != null ||
        (solve ? !input.solve_spec || (input.agent_mode ? solution.requests < 1 ||
          (input.agent_mode === 'quick' && solution.requests > 1) : solution.requests !== 0)
          : input.solve_spec != null || input.provider_consent != null || input.message !== '') ||
        !checkSolution(solution, candidates ?? (candidate ? [candidate] : []), result.statistics, solve)) {
      throw new TrialError('逐注或整组条件未通过本机核验，已停止展示。')
    }
  }
  const history = result.history_result
  if (history != null || historyRequest || input.history_query != null) {
    const archived = input.provider_consent == null
    if (!history || !live || simulated || result.source !== 'snapshot' || input.action !== 'ask' ||
        candidate !== null || candidates != null || reference != null || plan != null || result.tool_result != null ||
        (archived ? !!historyRequest || input.history_query != null :
          !historyRequest || !input.agent_mode || input.history_query !== historyRequest.query ||
          (input.agent_mode === 'quick' && history.requests !== 1)) ||
        !checkHistoryResult(history, historyRequest) ||
        history.recent.from_issue !== input.from_issue || history.recent.to_issue !== input.to_issue ||
        history.recent.verified !== result.statistics.sample_size ||
        !matchesNumbers(history.recent.red_counts, result.statistics.red_counts) ||
        !matchesNumbers(history.recent.blue_counts, result.statistics.blue_counts)) {
      throw new TrialError('历史分析与授权范围或本机开奖不符，已停止展示。')
    }
  }
  const source = input.reference?.plan
  if ((plan && !validPlan(plan, candidate ? 1 : candidates?.length ?? 0)) ||
      (reference && (!!plan !== !!reference.plan || (plan && !samePlan(plan, reference.plan!)))) ||
      (input.edit && source && (!plan || plan.set_id !== source.set_id ||
        plan.ticket_ids[0] !== source.ticket_ids[0] || plan.parent_revision !== source.revision)) ||
      (input.provider_consent && !input.edit && plan && plan.revision !== 1)) {
    throw new TrialError('未能核实本次方案和原注版本，请重新打开对话。')
  }
  // The stored snapshot intentionally omits the request's mode and consent.
  const answerLimit = live && (input.agent_mode || !input.provider_consent) ? agentTextLimit : 320
  const answer = input.action === 'ask' ? explanation : explain(input, result.statistics, simulated)
  if (input.count != null || candidates != null) {
    const invalid = new TrialError('未能核实整组号码、注数或去重结果，已停止展示。')
    if (!draft || input.action === 'analyze' || !input.count || !batchSizes.includes(input.count) ||
        !Array.isArray(candidates) || candidates.length !== input.count || candidate !== null ||
        reference != null || input.reference != null || edit != null || input.reference_consent != null ||
        (input.action !== 'complete' && (draft.pick.blue !== draft.locked.blue || !matchesNumbers(draft.pick.reds, draft.locked.reds))) ||
        (input.action === 'ask' && (simulated || textProblem(explanation, answerLimit)))) throw invalid
    const tickets = candidates.map(value => verifyCandidate(value, draft)!)
    if (new Set(tickets.map(ticketKey)).size !== input.count) throw invalid
    return { tickets, ticket: null, explanation: answer, reference: undefined }
  }
  if (reference != null && (simulated || !validReference(reference, input.issue, input.generation) ||
      input.from_issue !== reference.from_issue || input.to_issue !== reference.to_issue ||
      typeof answer !== 'string' || reference.answer !== [...answer].slice(0, 96).join('').trimEnd() ||
      (candidate === null ? reference.candidate !== null : !candidate || !reference.candidate ||
        candidate.blue !== reference.candidate.blue || !matchesNumbers(candidate.reds, reference.candidate.reds)))) {
    throw new TrialError('本次引用与回答不符，已停止展示。')
  }
  if (input.action === 'ask') {
    if (simulated || !draft || draft.pick.blue !== draft.locked.blue ||
        !matchesNumbers(draft.pick.reds, draft.locked.reds) || textProblem(explanation, answerLimit)) {
      throw new TrialError('未能核实本次回答，已停止展示。')
    }
    const ticket = candidate === null ? null : verifyCandidate(candidate, draft)
    if (edit && (!input.reference?.candidate || !matchesEdit(input.reference.candidate, edit, ticket))) {
      throw new TrialError('返回号码与本次修改要求不符，已停止展示。')
    }
    return { ticket, explanation, reference: reference ?? undefined }
  }
  return { ticket: verifyCandidate(candidate, draft), explanation: answer, reference: reference ?? undefined }
}

// Never echo an upstream error body in the trial UI.
const providerErrors: Record<string, string> = {
  PREVIOUS_UNAVAILABLE: previousUnavailable,
  TOOL_CONFLICT: toolConflict,
  TOOL_UNAVAILABLE: '本次工具请求未完成，请先核实预算，仍可手选与存图。',
  INSUFFICIENT_COMBINATIONS: insufficient,
  ASSISTANT_DISABLED: '助手已暂停，仍可手选与存图。',
  ASSISTANT_TIMEOUT: '助手响应超时，请先核实额度，避免重复发送。',
  ASSISTANT_BUSY: '助手正忙，请稍后再试。',
  ASSISTANT_UNAVAILABLE: '助手暂时不可用，仍可手选与存图。',
  INVALID_TICKET: '号码格式、注数或选号条件不符，未展示这组号码。请先核对条件，本次尝试可能已计费。',
  INVALID_EXPLANATION: '说明未通过核验，未展示这条回复。可用「走势统计」查证，本次尝试可能已计费。',
  INVALID_SUGGESTION: live ? '回答未通过核验，已停止展示。可先用「走势统计」查看本机结果，本次尝试可能已计费。' :
    '未能核实助手结果，请核对额度或继续手选。',
  INVALID_QUERY: '请刷新额度并重新确认发送范围。',
  REFERENCE_UNAVAILABLE: '引用已失效，请重新打开会话或发起新提问。',
  INPUT_LIMIT: '本次内容过长，请缩短问题后再试。',
  QUOTA_UNAVAILABLE: '暂时无法核实额度，请刷新额度。',
  QUOTA_EXHAUSTED: '今日次数已用完。',
  BUDGET_EXHAUSTED: 'DeepSeek 试用总额度不足，不随每日次数重置。',
  STALE_GENERATION: '开奖版本已变化，请重新核实期次。',
  STALE_ISSUE: '本期已截止，请重新核实期次。',
  REQUEST_UNCERTAIN: '本次结果待核实，请勿重复发送。',
}
export function providerError(code?: string, mode?: AgentMode | null) {
  if (mode && code === 'BUDGET_EXHAUSTED') return 'DeepSeek 预算不足，请刷新并查看预算详情。'
  if (mode && code === 'INPUT_LIMIT') return mode === 'deep'
    ? '内容过长，请缩短问题或取消引用后重试。' : '内容过长，请缩短问题或切换到深度分析。'
  return code && Object.hasOwn(providerErrors, code) ? providerErrors[code] : undefined
}

async function guestSuggestion(input: Api['SuggestionInput'], signal: AbortSignal): Promise<Api['SuggestionResult']> {
  const response = await fetch(base + 'suggest', {
    ...options, method: 'POST', signal, body: JSON.stringify(input),
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
  })
  if (!response.ok) {
    const failure: Api['Failure'] = await response.json()
    if (input.provider_consent === 'deepseek') {
      throw new TrialError(providerError(failure?.error?.code) ?? '请求未完成，请先核实试用额度。仍可手选与存图。')
    }
    const message = failure?.error?.message
    if (typeof message === 'string' && message) throw new TrialError(message)
    throw new Error()
  }
  return response.json()
}

export async function requestSuggestion(ctx: TrialContext, version: number, action: AssistantAction,
  authorization: Authorization, variant: number, history: readonly Draw[], signal: AbortSignal, suggest?: Suggest) {
  signal.throwIfAborted()
  const { quota, consent, question, follow, referenceConsent, contextId, count, agentMode, tool, historyRequest, solve } = authorization
  const localSolve = !!solve && !consent
  if (!localSolve && question && localOnly(question)) throw new TrialError('仅限本机处理，未发送给 AI。')
  if (localSolve ? !suggest || !live || agentMode || question || contextId :
    quota.spending ? !agentMode || !Object.hasOwn(modes, agentMode) || !suggest : agentMode !== undefined) {
    throw new TrialError('请核实助手模式并重新确认发送范围。')
  }
  const blocked = quotaBlock(checkedQuota(quota), agentMode)
  if (blocked && (!localSolve || !quota.enabled)) throw new TrialError(blocked)
  const simulated = !localSolve && quota.provider !== 'deepseek'
  const asking = action === 'ask' && !localSolve
  if ((count != null && (!live || !suggest)) ||
      (simulated || localSolve ? consent !== undefined || contextId !== undefined : consent !== 'deepseek') ||
      (asking ? simulated || !question || question !== question.trim() ||
        textProblem(question, agentMode ? agentTextLimit : 256) : question !== undefined)) {
    throw new TrialError('请核实助手模式并重新确认发送范围。')
  }
  if (!history.length || ctx.fromIssue !== history[0].code || ctx.toIssue !== history.at(-1)?.code) {
    throw new TrialError('走势范围已变化，请重新选择。')
  }
  if (tool?.task === 'avoid_previous') {
    if (tool.previous.resultState !== 'verified' || !hasResult(tool.previous)) throw new TrialError(previousUnavailable)
    if (previousConflict(ctx.draft, tool.previous)) throw new TrialError(toolConflict)
  }
  const { verified, counts } = countHits(history.filter(draw => draw.resultState === 'verified'))
  if (!verified && (action === 'analyze' || action === 'ask')) throw new TrialError('所选范围暂无已核实的开奖，请调整范围。')
  const statistics = { sample_size: verified, red_counts: counts.slice(0, 33), blue_counts: counts.slice(33) }
  const input: Api['SuggestionInput'] = {
    issue: ctx.issue, generation: ctx.generation, from_issue: ctx.fromIssue, to_issue: ctx.toIssue,
    draft_version: version, draft: constraints(ctx.draft, action), action, message: question ?? '', variant,
    ...(count != null && { count }),
    ...(agentMode && { agent_mode: agentMode }),
    ...(authorization.expectedOutput && { expected_output: authorization.expectedOutput }),
    ...(tool && { tool_task: tool.task }),
    ...(historyRequest && { history_query: historyRequest.query }),
    ...(solve && { solve_spec: solve.spec }),
    ...(consent && { provider_consent: consent }),
    ...(asking && { question_consent: true }),
    ...(live && asking && { analysis_consent: true }),
    ...(contextId && { context_id: contextId }),
    ...(follow && { reference: follow.reference, edit: follow.edit }),
    ...(referenceConsent && { reference_consent: referenceConsent }),
  }
  if (!validFollow(input) || (follow && !suggest && !contextId)) throw new TrialError('请核实上文、修改条件和本次授权。')
  const { result, note } = suggest ? await suggest(input, signal) : { result: await guestSuggestion(input, signal) }
  signal.throwIfAborted()
  if (result?.simulated !== simulated || result.source !== assistantSource ||
    result.action !== input.action || result.issue !== input.issue || result.generation !== input.generation ||
    result.from_issue !== input.from_issue || result.to_issue !== input.to_issue ||
    result.draft_version !== input.draft_version || result.statistics?.sample_size !== verified ||
    !matchesNumbers(result.statistics.red_counts, statistics.red_counts) ||
    !matchesNumbers(result.statistics.blue_counts, statistics.blue_counts)) {
    throw new TrialError('未能核实本次期次或统计，已停止展示。')
  }
  if (note && result.reference) throw new TrialError('使用偏好的答复不能作为上文。')
  return { ...checkedCard(input, result, tool, historyRequest, solve), statistics, simulated, note, toolResult: result.tool_result ?? undefined,
    solveResult: result.solve_result ?? undefined,
    historyResult: result.history_result ?? undefined,
    plan: result.plan ?? undefined }
}
