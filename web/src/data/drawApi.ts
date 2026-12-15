import { hasResult, type Draw } from '../domain/draw'
import { sameResult } from '../domain/results'
import { live } from '../trialModes'
import type { components, operations } from './api.generated'
import type { DrawDataset, ReadonlyDataset } from './draws'

type Api = components['schemas']
type Issue = Api['Issue']
type Query = operations['getDraws']['parameters']['query']

class Changed extends Error {}
export class DrawFailure extends Error {}
export class IssueWriteError extends Error {
  constructor(message: string, readonly recheck = true) {
    super(message)
  }
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new DrawFailure('期次或号码未通过校验，请稍后重试。')
}

export function instant(time: string | null) {
  check(typeof time === 'string' && /T.*(Z|[+-]\d\d:\d\d)$/.test(time) && Number.isFinite(Date.parse(time)))
  return Date.parse(time)
}

export function drawIdentity(row: Pick<Issue, 'code' | 'previous_code' | 'gap_before' | 'draw_date'>) {
  check(typeof row.code === 'string' && /^[0-9]+$/.test(row.code) &&
    (row.previous_code === null || (typeof row.previous_code === 'string' &&
      /^[0-9]+$/.test(row.previous_code) && row.previous_code !== row.code)))
  check(typeof row.gap_before === 'boolean' && (!row.gap_before || row.previous_code === null))
  check(typeof row.draw_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.draw_date) && Number.isFinite(Date.parse(row.draw_date)) &&
    new Date(row.draw_date).toISOString().slice(0, 10) === row.draw_date)
  return {
    code: row.code, date: row.draw_date, previousCode: row.previous_code,
    gapBefore: row.gap_before,
  }
}

export function draw(row: Issue, serverNow: number): Draw {
  const item: Draw = { ...drawIdentity(row), resultState: row.result_state, reds: row.reds, blue: row.blue }
  check(Array.isArray(row.reds))
  if (row.result_state === 'verified') {
    check(hasResult(item) && row.version !== null && Number.isSafeInteger(row.version) && row.version > 0)
    item.resultVersion = row.version
    if (row.result_checked_at != null) {
      check(typeof row.result_checked_at === 'string' && instant(row.result_checked_at) <= serverNow)
      item.resultCheckedAt = row.result_checked_at
    }
  } else {
    check((row.result_state === 'pending' || row.result_state === 'review') &&
      row.version === null && row.result_checked_at == null && row.reds.length === 0 && row.blue === null)
  }
  return item
}

async function request<T>(url: string, signal: AbortSignal): Promise<T> {
  // A transport may finish after switching away. Never follow it with a range read or retry.
  signal.throwIfAborted()
  if (import.meta.env.DEV && !live && import.meta.env.MODE !== 'guest' &&
    globalThis.document?.documentElement.hasAttribute('data-rollover-trial')) {
    const { trialRequest } = await import('./rolloverTrial')
    signal.throwIfAborted()
    return trialRequest(url) as T
  }
  const res = await fetch(url, { signal, cache: 'no-store', credentials: 'omit', redirect: 'error' })
  if (!res.ok) {
    const failure: Api['Failure'] | null = await res.json().catch(() => null)
    if (res.status === 409 && failure?.error?.code === 'STALE_GENERATION') throw new Changed()
    throw new DrawFailure(res.status === 503 ? '开奖数据暂不可用，请稍后重试。' : '未能读取期次，请重试。')
  }
  const body = await res.json()
  signal.throwIfAborted()
  return body
}

function currentIssue(state: Api['State']) {
  const { source, generation, current_issue: current } = state
  if ((import.meta.env.MODE === 'guest' || live) && source !== 'snapshot') {
    throw new DrawFailure('开奖数据来源未通过核验，已暂停加载。请稍后重试。')
  }
  const now = instant(state.server_now)
  check((source === 'snapshot' || source === 'sample') &&
    Number.isSafeInteger(generation) && generation > 0)
  if (current === null) return null
  const next = draw(current, now)
  const cutoff = instant(current.cutoff_at)
  check(current.schedule_state === 'verified' && current.result_state === 'pending' &&
    instant(current.selection_from) <= now && now < cutoff)
  return { next, remaining: cutoff - now }
}

// Preflight a confirmed-sheet mutation. Only public issue metadata is requested.
// The callback rechecks elapsed time after waiting for the IndexedDB transaction.
export async function checkSheetWindow(data: DrawDataset): Promise<() => void> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 6000)
  const started = performance.now()
  try {
    const state = await request<Api['State']>('/api/v1/state', controller.signal)
    const active = currentIssue(state)
    if (!active || state.source !== data.source || active.next.code !== data.next.code ||
      active.next.date !== data.next.date || state.generation < data.generation) {
      throw new IssueWriteError('期次安排已变化，本期号码单未修改。正在核对当前期。')
    }
    // The development sample clock is frozen until the next simulated phase.
    return () => {
      if (state.source === 'snapshot' && performance.now() - started >= active.remaining) {
        throw new IssueWriteError('已到本期截止时间，号码单未修改。正在核对当前期。')
      }
    }
  } catch (error) {
    if (error instanceof IssueWriteError) throw error
    throw new IssueWriteError('暂时无法核实当前期，号码单未修改。请检查连接后重试。', false)
  } finally {
    clearTimeout(timer)
  }
}

async function loadWindow(signal: AbortSignal, previous?: ReadonlyDataset): Promise<ReadonlyDataset> {
  const started = performance.now()
  const state = await request<Api['State']>('/api/v1/state', signal)
  const { source, generation, server_now: serverNow, history_count: count } = state
  // An entry switch changes availability independently of the draw generation.
  const canReplay = state.replay_enabled === true
  const active = currentIssue(state)
  const next = active?.next ?? null
  const cutoffAt = state.current_issue?.cutoff_at ?? undefined
  const deadline = active && source === 'snapshot' ? started + active.remaining : undefined
  check(Number.isInteger(count) && count >= 0 && count <= 100)
  const now = instant(serverNow)
  const latest = state.latest_draw === null ? null : draw(state.latest_draw, now)
  if (latest) check(hasResult(latest))
  const pending = new Map<string, Draw>()
  for (const issue of state.pending_issues) {
    const item = draw(issue, now)
    check(!hasResult(item) && !pending.has(item.code) && item.code !== next?.code && item.code !== latest?.code)
    pending.set(item.code, item)
  }
  // A published generation is immutable, but its visible range moves at cutoff.
  // Most heartbeats need only the state response. Keep the history array stable
  // so an unchanged clock check cannot re-initialize a user's analysis.
  if (previous?.source === source && previous.generation === generation &&
    previous.next?.code === next?.code && previous.next?.date === next?.date &&
    previous.history.length === count && previous.history[0]?.code === state.history_from &&
    previous.history.at(-1)?.code === state.history_to) {
    check(latest && previous.latest ? sameResult(latest, previous.latest) : latest === previous.latest)
    for (const item of previous.history) {
      const waiting = pending.get(item.code)
      check(waiting ? waiting.resultState === item.resultState && waiting.date === item.date : hasResult(item))
    }
    return { ...previous, serverNow, deadline, cutoffAt, canReplay }
  }
  const history: Draw[] = []
  if (count > 0) {
    check(state.history_from && state.history_to)
    const query: Query = { from: state.history_from, to: state.history_to, generation }
    const params = new URLSearchParams({ ...query, generation: String(generation) })
    const result = await request<Api['Draws']>('/api/v1/draws?' + params, signal)
    if (source !== result.source || generation !== result.generation ||
        (next?.code ?? null) !== result.current_code) throw new Changed()
    check(result.draws.length === count && result.draws[0].code === query.from &&
      result.draws[count - 1].code === query.to)
    const seen = new Set<string>()
    for (const row of result.draws) {
      const item = draw(row, now)
      const preceding = history.at(-1)
      check(item.code !== next?.code && !seen.has(item.code))
      const waiting = pending.get(item.code)
      check(waiting ? waiting.resultState === item.resultState && waiting.date === item.date : hasResult(item))
      if (preceding) check(item.date > preceding.date && (item.gapBefore || item.previousCode === preceding.code))
      seen.add(item.code)
      history.push(item)
    }
    const last = history[count - 1]
    for (const item of pending.values()) check(seen.has(item.code) || item.date < history[0].date)
    if (next) check(next.date > last.date && (next.gapBefore || next.previousCode === last.code))
    const confirmed = [...history].reverse().find(hasResult)
    if (confirmed) check(latest && sameResult(confirmed, latest))
    else if (latest) check(latest.date < history[0].date)
  } else {
    check(state.history_from === null && state.history_to === null && latest === null && !pending.size)
  }
  return { history, latest, next, generation, serverNow, source, deadline, cutoffAt, canReplay }
}

// A new generation or a cutoff between the two reads invalidates the entire pair.
export async function loadDraws(signal: AbortSignal, previous?: ReadonlyDataset): Promise<ReadonlyDataset> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await loadWindow(signal, previous)
    } catch (error) {
      if (error instanceof Changed && !attempt) continue
      if (error instanceof Changed) throw new DrawFailure('期次正在更新，请稍后重试。')
      throw error
    }
  }
}
