import type { components } from '../data/api.generated'
import { instant } from '../data/drawApi'
import type { Draft } from '../domain/picker'
import { toTicket } from '../domain/tickets'

type Api = components['schemas']
export type Quota = Api['AssistantQuota']
export type TrialContext = {
  issue: string; generation: number; fromIssue: string; toIssue: string; draft: Draft
}
export class TrialError extends Error {}

const base = '/api/v1/assistant/'
const options = { cache: 'no-store', credentials: 'same-origin', redirect: 'error' } as const

export async function readQuota(signal: AbortSignal): Promise<Quota> {
  const read = async () => {
    const response = await fetch(base + 'quota', { ...options, signal })
    if (!response.ok) throw new Error()
    const quota: Quota = await response.json()
    const { limit, remaining, pending, enabled, budget_available, resets_at } = quota
    if (![limit, remaining, pending].every(n => Number.isSafeInteger(n) && n >= 0) ||
      remaining > Math.max(0, limit - pending) ||
      typeof enabled !== 'boolean' || typeof budget_available !== 'boolean') throw new Error()
    instant(resets_at)
    return quota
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

export function completionRequest({ issue, generation, fromIssue, toIssue, draft }: TrialContext, version: number) {
  // A saved draft may have local identifiers. Send only the visible selection and rules.
  const { pick, locked, excluded } = draft
  return {
    issue, generation, from_issue: fromIssue, to_issue: toIssue, draft_version: version,
    action: 'complete', message: '',
    draft: {
      pick: { reds: [...pick.reds], blue: pick.blue },
      locked: { reds: [...locked.reds], blue: locked.blue },
      excluded: { reds: [...excluded.reds], blues: [...excluded.blues] },
    },
  } satisfies Api['SuggestionInput']
}

export async function simulate(input: ReturnType<typeof completionRequest>, signal: AbortSignal) {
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
  const result: Api['SuggestionResult'] = await response.json()
  const candidate = result?.candidate
  const ticket = candidate && toTicket(candidate)
  const { pick, excluded } = input.draft
  if (!ticket || result.simulated !== true || result.source !== 'sample' ||
    result.action !== input.action || result.issue !== input.issue || result.generation !== input.generation ||
    result.from_issue !== input.from_issue || result.to_issue !== input.to_issue ||
    result.draft_version !== input.draft_version || ticket.reds.some((n, i) => candidate.reds[i] !== n) ||
    !pick.reds.every(n => ticket.reds.includes(n)) ||
    (pick.blue !== null && pick.blue !== ticket.blue) ||
    ticket.reds.some(n => excluded.reds.includes(n)) || excluded.blues.includes(ticket.blue)) {
    throw new TrialError('未能核实本次组合，已停止展示。')
  }
  return ticket
}
