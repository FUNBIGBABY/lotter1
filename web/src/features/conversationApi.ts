import { assistantSource, live, personal } from '../trialModes'
import { AccountError, accountRequest } from '../data/accountRequest'
import type { components } from '../data/api.generated'
import { instant } from '../data/drawApi'
import { prompts } from '../domain/assistantCommands'
import { insufficient } from '../domain/assistantBatch'
import { agentTextLimit, textProblem } from '../domain/assistantQuestion'
import { validDraft } from '../domain/book'
import { createHistory } from '../domain/picker'
import { checkedCard, checkedQuota, providerError, validFollow } from './assistantTrialApi'
import type { Turn } from './AssistantChat'
import { MemoryError, memoryNote, type Memory, type TemporaryMemory } from './preferenceApi'
import { modes } from './agentBudget'
import { batchDelta, newIdentity, sameBatch, type BatchPreview } from './batchVersions'
import { samePlan } from '../domain/planIdentity'
import { reevaluate } from '../domain/planPreview'
import type { Draft } from '../domain/picker'

type Api = components['schemas']
export type Conversation = Api['ConversationSummary']
export type Destination = { temporary: boolean; current: Conversation | null }

const root = 'me/conversations'
const errors: Record<string, string> = {
  BATCH_CONFLICT: '号码重复或与原条件冲突，请核对后重试。',
  REFERENCE_UNAVAILABLE: '原方案已变化，请重新打开会话。',
  INSUFFICIENT_COMBINATIONS: insufficient,
  VERSION_CONFLICT: '会话已在其他设备更新，请重新打开会话历史。',
  CONVERSATION_NOT_FOUND: '会话已被删除，请打开会话历史或新建对话。',
  SESSION_CHANGED: personal ? '个人会话已变化，请重新连接。' : '登录状态已变化，请重新登录。',
  LOGIN_REQUIRED: personal ? '请重新连接个人服务。' : '请先登录后再使用账号会话。',
  ACCOUNT_PAUSED: personal ? '个人服务已暂停，请重新连接。' : '账号服务已暂停，仍可使用本机选号。',
  QUOTA_EXHAUSTED: '今日次数已用完。',
  BUDGET_EXHAUSTED: '今日试用预算不足。',
  STALE_GENERATION: '开奖版本已变化，请重新核实期次。',
  STALE_ISSUE: '本期已截止，请重新核实期次。',
  ASSISTANT_BUSY: '助手正忙，请稍后再试。',
  ASSISTANT_DISABLED: '助手已暂停，仍可手选与存图。',
}
const failure = (code?: string) => new AccountError(code && Object.hasOwn(errors, code) ? errors[code] :
  '未能核实会话，请重新打开会话历史查看结果。')
function check(value: unknown): asserts value {
  if (!value) throw failure()
}
const positive = (n: number) => Number.isSafeInteger(n) && n > 0
function verifySummary(item: Conversation) {
  check(typeof item?.id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(item.id) &&
    positive(item.version) && typeof item.title === 'string' && item.title.trim())
  instant(item.updated_at)
}

export async function accountQuota(csrf: string, signal: AbortSignal) {
  return checkedQuota(await accountRequest<Api['AssistantQuota']>(root + '/quota', 'GET', csrf, undefined, signal, failure))
}

export async function assistantPost<T>(action: 'suggest' | 'plan', csrf: string, body: object, signal: AbortSignal,
  onError: (code?: string, retry?: number, detail?: string) => AccountError, timeoutMs?: number, stoppable = true) {
  const idempotencyKey = crypto.randomUUID()
  const stop = () => {
    if (signal.reason !== 'user-stop') return
    // Aborting fetch alone may leave a request running behind the browser.
    // Send just its key. No question, preferences, or second model request.
    void accountRequest<Api['StopReceipt']>(root + '/stop', 'POST', csrf, undefined, undefined, failure,
      { idempotencyKey, timeoutMs: 4000 }).catch(() => {
        // Stopping is best effort. The chat asks the user to check history and cost.
      })
  }
  if (stoppable) signal.addEventListener('abort', stop, { once: true })
  return accountRequest<T>(root + '/' + action, 'POST', csrf, body, signal,
    onError, { idempotencyKey, timeoutMs }).finally(() => signal.removeEventListener('abort', stop))
}

export async function sendTurn(csrf: string, target: Destination, input: Api['SuggestionInput'], signal: AbortSignal,
  memory?: Memory | TemporaryMemory, confirmLocked = false) {
  const { temporary, current } = target
  check(!temporary || !current)
  const deepseek = input.provider_consent === 'deepseek'
  const mode = input.agent_mode
  check(mode == null || (live && deepseek && Object.hasOwn(modes, mode)))
  const asking = input.action === 'ask'
  const localSolve = input.solve_spec != null && !deepseek
  check(validFollow(input) && (input.context_id == null || (temporary && deepseek)) &&
    (!input.reference || (temporary ? !!input.context_id : !!current)))
  check(asking && !localSolve ? deepseek && input.question_consent === true && !textProblem(input.message, mode ? agentTextLimit : 256) &&
    input.message === input.message.trim() : input.question_consent == null)
  const grant = memory && 'temporary_grant' in memory ? memory.temporary_grant : undefined
  check(!memory || (memory.enabled && temporary === !!grant && input.action !== 'analyze' && !asking))
  check(!confirmLocked || memory)
  const body: Omit<Api['ConversationInput'], 'confirm_locked'> & { confirm_locked?: boolean } = {
    mode: temporary ? 'temporary' : 'ordinary', conversation_id: current?.id ?? null,
    base_version: current?.version ?? 0, suggestion: asking ? input : { ...input, message: '' },
    ...(memory && { memory_version: memory.version }),
    ...(grant && { temporary_grant: grant }),
    ...(memory && confirmLocked && { confirm_locked: true }),
  }
  const turnError = (code?: string, _retry?: number, detail?: string) => {
    if (input.solve_spec && (code === 'SOLVE_CONFLICT' || code === 'SOLVE_LIMIT')) {
      // A search bound says nothing about feasibility. Only a proven conflict
      // can ask the user to reconsider a particular constraint.
      const hint = code === 'SOLVE_LIMIT' ? '本机搜索达到上限，尚未找到完整方案。可按原条件再试。' :
        '必须条件有冲突。' + (detail || '请核对每注和整组的要求。')
      return new AccountError(hint + ' 本机生成这一步未调用模型。')
    }
    if (localSolve && code === 'ASSISTANT_TIMEOUT') {
      return new AccountError('本机生成响应超时，结果待核实。这一步未调用模型，请先查看会话记录。')
    }
    if (code?.startsWith('MEMORY_') || (grant && (code === 'SESSION_CHANGED' || code === 'PREFERENCE_UNAVAILABLE'))) {
      return new MemoryError(code)
    }
    const hint = (deepseek || localSolve) && providerError(code, mode)
    return hint ? new AccountError(hint) : failure(code)
  }
  const reply = await assistantPost<Api['ConversationReply']>('suggest', csrf, body, signal, turnError,
    mode ? modes[mode].timeout : deepseek ? 25000 : undefined, !!mode || localSolve)
  check(reply.result?.simulated === (!deepseek && !localSolve))
  const { conversation } = reply
  if (temporary) check(conversation === null)
  else {
    check(conversation)
    verifySummary(conversation)
    check((!current || conversation.id === current.id) && conversation.version === (current?.version ?? 0) + 1)
  }
  check(!!reply.memory === !!memory && !(memory && reply.result.reference))
  const note = reply.memory ? memoryNote(reply.memory, reply.result.candidates ?? reply.result.candidate, memory) : undefined
  return { ...reply, note }
}

export async function listConversations(csrf: string, offset: number, signal: AbortSignal) {
  const page = await accountRequest<Api['ConversationList']>(root + '?offset=' + offset, 'GET', csrf, undefined, signal, failure)
  check(Array.isArray(page.items) && page.items.length <= 20 && (page.next_offset === null ||
    (page.items.length > 0 && page.next_offset === offset + page.items.length)))
  page.items.forEach(verifySummary)
  return page
}

export async function deleteConversation(csrf: string, item: Conversation, signal: AbortSignal) {
  verifySummary(item)
  const result = await accountRequest<Api['ConversationDeleted']>(root + '/' + item.id + '?version=' + item.version,
    'DELETE', csrf, undefined, signal, failure)
  check(result.id === item.id)
}

// Old results are snapshots. Do not reinterpret them with today's range, draft or issue.
function restoreTurn({ suggestion, result, label, version, memory }: Api['ConversationTurn']): Turn {
  const { issue, generation, from_issue, to_issue, action, draft } = suggestion
  const asking = action === 'ask'
  check(typeof label === 'string' && label.trim() && positive(version) && positive(generation) &&
    [issue, from_issue, to_issue].every(id => typeof id === 'string' && /^\d+$/.test(id)) &&
    suggestion.provider_consent == null && suggestion.question_consent == null && suggestion.analysis_consent == null &&
    suggestion.message === '' && suggestion.agent_mode == null && suggestion.tool_task == null &&
    suggestion.history_query == null && suggestion.solve_spec == null && suggestion.expected_output == null &&
    suggestion.reference == null && suggestion.reference_consent == null && suggestion.edit == null &&
    suggestion.context_id == null && !(memory && result.reference) &&
    typeof result.simulated === 'boolean' && result.source === assistantSource && result.issue === issue &&
    result.generation === generation && result.from_issue === from_issue && result.to_issue === to_issue &&
    result.action === action && result.draft_version === suggestion.draft_version &&
    ['analyze', 'suggest', 'complete', 'ask'].includes(action) && (action === 'analyze') === (draft === null) &&
    (!asking || (label === prompts.ask && !memory)))
  const rules = draft ? { ...draft, origin: 'manual' as const } : createHistory().present
  check(validDraft(rules))
  const { sample_size: size, red_counts: reds, blue_counts: blues } = result.statistics
  const counts = (values: number[], length: number, total: number) => Array.isArray(values) && values.length === length &&
    values.every(n => Number.isSafeInteger(n) && n >= 0 && n <= size) && values.reduce((a, b) => a + b, 0) === total
  check(Number.isSafeInteger(size) && size >= (action === 'analyze' || asking ? 1 : 0) && size <= 100 &&
    counts(reds, 33, size * 6) && counts(blues, 16, size))
  const { ticket, tickets, explanation, reference } = checkedCard(suggestion, result)
  const revised = !!tickets && !!result.plan && result.plan.revision > 1
  if (revised) check(!memory && !result.solve_result?.requests && result.plan!.revision <= version)
  return {
    instruction: { action, draft: rules, label: revised ? '多注方案更新' : label, count: suggestion.count ?? undefined },
    version: -1, range: from_issue + ' – ' + to_issue,
    archived: { issue, generation, version }, ticket, reference, plan: result.plan ?? undefined,
    ...(result.tool_result && { toolResult: result.tool_result }),
    ...(result.history_result && { historyResult: result.history_result }),
    ...(result.solve_result && { solveResult: result.solve_result }),
    ...(tickets && { tickets }),
    ...(asking && assistantSource === 'snapshot' && { bounds: { from: from_issue, to: to_issue } }),
    memory: memory ? memoryNote(memory, result.candidates ?? result.candidate) : undefined,
    simulated: result.simulated, answer: revised ? result.explanation : explanation,
    statistics: result.statistics,
  }
}

export async function openConversation(csrf: string, item: Conversation, signal: AbortSignal, before?: number) {
  verifySummary(item)
  const path = root + '/' + item.id + (before ? '?before=' + before : '')
  const { conversation, turns, next_before } = await accountRequest<Api['ConversationDetail']>(path,
    'GET', csrf, undefined, signal, failure)
  verifySummary(conversation)
  check(conversation.id === item.id && conversation.version >= item.version)
  if (before && conversation.version !== item.version) throw failure('VERSION_CONFLICT')
  const end = before ?? conversation.version + 1
  check(Array.isArray(turns) && turns.length > 0 && turns.length <= 20 &&
    turns.every((turn, i) => turn.version === end - turns.length + i) &&
    next_before === (turns[0].version === 1 ? null : turns[0].version))
  return { conversation, archived: turns.map(restoreTurn), before: next_before }
}

export async function reviseBatch(csrf: string, current: Conversation, preview: BatchPreview, draft: Draft,
  signal: AbortSignal) {
  const { source, target } = preview
  check(source.plan && source.archived && !source.memory && preview.change.kind !== 'compare')
  const { issue, generation, version } = source.archived
  const locked = { reds: [...draft.locked.reds], blue: draft.locked.blue }
  const body: Api['BatchRevision'] = {
    conversation_id: current.id, base_version: current.version, issue, generation,
    source_version: version, source_plan: source.plan,
    current: { pick: locked, locked, excluded: { reds: [...draft.excluded.reds], blues: [...draft.excluded.blues] } },
    ...(target ? { restore_version: target.archived!.version } : batchDelta(preview)),
  }
  const { turn, request_id, conversation } = await accountRequest<Api['BatchRevisionReply']>(
    root + '/revise', 'POST', csrf, body, signal, failure)
  verifySummary(conversation)
  check(conversation.id === current.id && conversation.version === current.version + 1 &&
    turn.version === conversation.version && turn.result.request_id === request_id)
  const revised = restoreTurn(turn)
  check(revised.archived?.issue === issue && revised.archived.generation === generation &&
    revised.plan && samePlan(revised.plan, newIdentity(preview)) && sameBatch(revised.tickets, preview.tickets) &&
    revised.range === source.range && revised.instruction.action === source.instruction.action &&
    JSON.stringify(revised.instruction.draft) === JSON.stringify(source.instruction.draft) &&
    JSON.stringify(revised.statistics) === JSON.stringify(source.statistics) &&
    JSON.stringify(revised.solveResult) === JSON.stringify(reevaluate(source, preview.tickets)))
  return { turn: revised, conversation }
}

// A recall never changes the transcript's scroll cursor or active conversation.
// Read only this thread, a page at a time. A concurrent write invalidates the
// display positions, so never splice a new header onto an old page.
export async function readPlanTurns(csrf: string, item: Conversation, signal: AbortSignal) {
  const pages: Turn[][] = []
  let before: number | undefined
  do {
    signal.throwIfAborted()
    const page = await openConversation(csrf, item, signal, before)
    if (page.conversation.version !== item.version) throw failure('VERSION_CONFLICT')
    pages.push(page.archived.filter(turn => turn.ticket || turn.tickets))
    before = page.before ?? undefined
  } while (before)
  return pages.reverse().flat()
}
