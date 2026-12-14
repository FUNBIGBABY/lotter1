import type { components } from '../data/api.generated'
import { instant } from '../data/drawApi'
import { countHits, digits } from '../domain/chart'
import type { Draw } from '../domain/draw'
import type { Draft } from '../domain/picker'
import { toTicket, type Ticket } from '../domain/tickets'

type Api = components['schemas']
export type Quota = Api['AssistantQuota']
export type AssistantAction = Api['SuggestionInput']['action']
export type TrialContext = {
  issue: string; generation: number; fromIssue: string; toIssue: string; draft: Draft
}
export class TrialError extends Error {}
export type Suggest = (input: Api['SuggestionInput'], signal: AbortSignal) =>
  Promise<{ result: Api['SuggestionResult']; note?: string }>

const base = '/api/v1/assistant/'
const options = { cache: 'no-store', credentials: 'same-origin', redirect: 'error' } as const

export function checkedQuota(quota: Quota) {
  const { limit, remaining, pending, enabled, budget_available, resets_at } = quota
  if (![limit, remaining, pending].every(n => Number.isSafeInteger(n) && n >= 0) ||
    remaining > Math.max(0, limit - pending) ||
    typeof enabled !== 'boolean' || typeof budget_available !== 'boolean') throw new Error()
  instant(resets_at)
  return quota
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

export function quotaBlock(quota: Quota | null) {
  if (!quota) return '未能核实次数，请刷新额度'
  if (!quota.enabled) return '助手试用已暂停'
  if (!quota.remaining) return quota.pending ? '暂无可用次数' : '今日次数已用完'
  if (!quota.budget_available) return '今日试用预算不足'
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

export function verifyCandidate(candidate: Api['Candidate'] | null, draft: Api['SuggestionDraft'] | null): Ticket | null {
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

export function explain(input: Api['SuggestionInput'], stats: Api['DrawFrequencies']) {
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
  if (!kept) return '其余号码按固定规则模拟生成。'
  const source = input.action === 'complete' ? '保留选中' : '保留锁定'
  return source + '的 ' + kept + ' 个号码，模拟补齐 ' + (7 - kept) + ' 个。'
}

async function guestSuggestion(input: Api['SuggestionInput'], signal: AbortSignal): Promise<Api['SuggestionResult']> {
  const response = await fetch(base + 'suggest', {
    ...options, method: 'POST', signal, body: JSON.stringify(input),
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
  })
  if (!response.ok) {
    const failure: Api['Failure'] = await response.json()
    const message = failure?.error?.message
    if (typeof message === 'string' && message) throw new TrialError(message)
    throw new Error()
  }
  return response.json()
}

export async function requestSuggestion(ctx: TrialContext, version: number, action: AssistantAction,
  message: string, variant: number, history: readonly Draw[], signal: AbortSignal, suggest?: Suggest) {
  signal.throwIfAborted()
  if (!history.length || ctx.fromIssue !== history[0].code || ctx.toIssue !== history.at(-1)?.code) {
    throw new TrialError('走势范围已变化，请重新选择。')
  }
  const { verified, counts } = countHits(history.filter(draw => draw.resultState === 'verified'))
  if (!verified && action === 'analyze') throw new TrialError('所选范围暂无已核实的开奖，请调整范围。')
  const statistics = { sample_size: verified, red_counts: counts.slice(0, 33), blue_counts: counts.slice(33) }
  const input: Api['SuggestionInput'] = {
    issue: ctx.issue, generation: ctx.generation, from_issue: ctx.fromIssue, to_issue: ctx.toIssue,
    draft_version: version, draft: constraints(ctx.draft, action), action, message, variant,
  }
  const { result, note } = suggest ? await suggest(input, signal) : { result: await guestSuggestion(input, signal) }
  signal.throwIfAborted()
  if (result?.simulated !== true || result.source !== 'sample' ||
    result.action !== input.action || result.issue !== input.issue || result.generation !== input.generation ||
    result.from_issue !== input.from_issue || result.to_issue !== input.to_issue ||
    result.draft_version !== input.draft_version || result.statistics?.sample_size !== verified ||
    !matchesNumbers(result.statistics.red_counts, statistics.red_counts) ||
    !matchesNumbers(result.statistics.blue_counts, statistics.blue_counts)) {
    throw new TrialError('未能核实本次期次或统计，已停止展示。')
  }
  const ticket = verifyCandidate(result.candidate, input.draft)
  // Build the visible summary from local facts. No arbitrary model text reaches the card.
  return { ticket, statistics, explanation: explain(input, statistics), note }
}
