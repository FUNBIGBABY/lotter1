import { DrawFailure, IssueWriteError, loadDraws } from './drawApi'
import type { ReadonlyDataset } from './draws'
import { trackResults } from '../domain/results'

export type ClockState = {
  data: ReadonlyDataset
  expired: boolean
  error: string
  checking: boolean
}

export function initialClock(data: ReadonlyDataset): ClockState {
  return { data, expired: data.deadline !== undefined && performance.now() >= data.deadline,
    error: '', checking: false }
}

const retryDelay = 15000
const checkInterval = 60000

// One clock per connected page. A deadline is independent of polling and may
// interrupt a stalled request. Never grant an old page a new editing window.
export function watchIssues(initial: ReadonlyDataset, notify: (state: ClockState) => void) {
  let state = initialClock(initial)
  const acceptResults = trackResults(initial.history, initial.latest)
  let poll: number | undefined
  let deadline: number | undefined
  let request: AbortController | null = null
  let stopped = false

  function update(change: Partial<ClockState>) {
    state = { ...state, ...change }
    notify(state)
  }

  function schedule(delay: number) {
    window.clearTimeout(poll)
    poll = window.setTimeout(() => { void refresh() }, delay)
  }

  function armDeadline() {
    window.clearTimeout(deadline)
    const end = state.data.deadline
    if (end === undefined) return
    const remaining = end - performance.now()
    if (remaining > 0) {
      deadline = window.setTimeout(armDeadline, Math.min(Math.ceil(remaining), 2_000_000_000))
      return
    }
    update({ expired: true })
    void refresh()
  }

  function accept(next: ReadonlyDataset) {
    const { data, expired } = state
    const same = next.next?.code === data.next?.code
    const previous = data.next
    const last = data.history.at(-1)
    if (next.source !== data.source || next.generation < data.generation ||
      (next.serverNow && data.serverNow && Date.parse(next.serverNow) < Date.parse(data.serverNow)) ||
      (previous && next.next && !same && next.next.date <= previous.date) ||
      (next.next && last && next.next.date <= last.date) ||
      (last && (!next.history.length || next.history.at(-1)!.date < last.date))) {
      throw new DrawFailure('期次来源或进度发生变化，请核实数据后重新读取。')
    }
    if (previous && !next.next && !next.history.some(draw => draw.code === previous.code)) {
      throw new DrawFailure('原期安排暂时无法核实，已保留本页记录。')
    }
    if (same && previous) {
      if (expired || next.next!.date !== previous.date) {
        throw new DrawFailure('正在等待更新后的期次安排。')
      }
      if (data.deadline !== undefined && next.deadline !== undefined && data.cutoffAt === next.cutoffAt) {
        next = { ...next, deadline: Math.min(data.deadline, next.deadline) }
      }
    }
    if (next.deadline !== undefined && next.deadline <= performance.now()) {
      throw new DrawFailure('读取期间已到截止时间，正在等待最新安排。')
    }
    if (!acceptResults(next.history, next.latest)) {
      throw new DrawFailure('开奖版本回退或同一版本内容不一致，已保留上次核实的记录。')
    }
    update({ data: next, expired: false, error: '', checking: false })
    armDeadline()
    schedule(checkInterval)
  }

  async function refresh() {
    if (stopped) return
    window.clearTimeout(poll)
    request?.abort()
    const current = new AbortController()
    request = current
    const timeout = window.setTimeout(() => current.abort(), 8000)
    update({ checking: true })
    try {
      const next = await loadDraws(current.signal, state.data)
      if (request === current && !current.signal.aborted) accept(next)
    } catch (error) {
      if (request !== current) return
      update({ checking: false, error: error instanceof DrawFailure ? error.message : '无法核实当前期，请检查网络。' })
      schedule(retryDelay)
    } finally {
      window.clearTimeout(timeout)
      if (request === current) request = null
    }
  }

  function offline() {
    request?.abort()
    request = null
    update({ checking: false, error: '网络已断开，连接恢复后将自动核实期次。' })
    schedule(retryDelay)
  }

  function visible() {
    if (document.visibilityState === 'visible') void refresh()
  }

  function restored(event: PageTransitionEvent) {
    if (event.persisted) void refresh()
  }

  function guard(code: string) {
    const { data, expired, error } = state
    if (stopped || expired || error || data.next?.code !== code ||
        (data.deadline !== undefined && performance.now() >= data.deadline)) {
      throw new IssueWriteError('期次已截止或待核实，号码单未修改。')
    }
  }

  schedule(checkInterval)
  armDeadline()
  document.addEventListener('visibilitychange', visible)
  window.addEventListener('pageshow', restored)
  window.addEventListener('online', refresh)
  window.addEventListener('offline', offline)
  return { refresh, guard, stop() {
    stopped = true
    window.clearTimeout(poll)
    window.clearTimeout(deadline)
    request?.abort()
    request = null
    document.removeEventListener('visibilitychange', visible)
    window.removeEventListener('pageshow', restored)
    window.removeEventListener('online', refresh)
    window.removeEventListener('offline', offline)
  } }
}
