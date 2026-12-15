import { hasResult, type Draw } from '../domain/draw'
import type { components } from './api.generated'
import { draw, drawIdentity, instant } from './drawApi'
import { live } from '../trialModes'

type Api = components['schemas']
type ResponseBody = Api['ReplayHistory'] | Api['ReplayReveal']

export type ReplayWindow = {
  target: Draw
  history: readonly Draw[]
  source: Api['ReplayHistory']['source']
  generation: number
  serverNow: string
}

export class ReplayFailure extends Error {
  constructor(message: string, readonly reload = false) {
    super(message)
  }
}

export class ReplayClosed extends ReplayFailure {
  constructor() {
    super('历史回放已关闭，请退出回放返回当期。')
  }
}

function stale() {
  return new ReplayFailure('开奖数据已更新，请重新读取回放后再揭晓。', true)
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new ReplayFailure('回放数据未通过校验，请稍后重试。')
}

const envelope = ['request_id', 'source', 'generation', 'server_now']
const identity = ['code', 'draw_date', 'previous_code', 'gap_before']
const issueFields = [...identity, 'selection_from', 'cutoff_at', 'schedule_state',
  'result_state', 'version', 'result_checked_at', 'reds', 'blue']

// Reject unexpected fields even when the view would not display them. A response
// carrying a second result or a live summary is not a valid replay window.
function only(row: object, fields: string[]) {
  check(Object.keys(row).every(key => fields.includes(key)))
}

function blankTarget(row: Api['ReplayTarget'], now: number): Draw {
  only(row, identity)
  const target = drawIdentity(row)
  check(Date.parse(target.date + 'T00:00:00+08:00') <= now)
  return { ...target, resultState: 'pending', reds: [], blue: null }
}

function replayDraw(row: Api['Issue'], now: number) {
  only(row, issueFields)
  if (row.schedule_state === 'verified') {
    const cutoff = instant(row.cutoff_at)
    check(instant(row.selection_from) < cutoff && cutoff <= now)
  } else {
    check((row.schedule_state === 'pending' || row.schedule_state === 'suspended') &&
      row.selection_from === null && row.cutoff_at === null)
  }
  const item = draw(row, now)
  if (item.resultCheckedAt) check(Date.parse(item.date + 'T00:00:00+08:00') <= Date.parse(item.resultCheckedAt))
  return item
}

// No live clock, shared request cache, sample fallback or automatic POST retry.
async function request<T>(code: string, signal: AbortSignal, generation: number | null,
  parse: (body: ResponseBody, now: number) => T): Promise<T> {
  signal.throwIfAborted()
  if (typeof code !== 'string' || !/^[0-9]+$/.test(code)) throw new ReplayFailure('请输入有效的回放期号。')
  const reveal = generation !== null
  if (reveal) check(Number.isSafeInteger(generation) && generation > 0)
  const path = reveal ? 'reveal?generation=' + generation : 'history'
  let response: Response
  try {
    response = await fetch('/api/v1/replay/' + code + '/' + path, {
      method: reveal ? 'POST' : 'GET', signal, cache: 'no-store', credentials: 'omit', redirect: 'error',
    })
  } catch {
    signal.throwIfAborted()
    throw new ReplayFailure('无法连接回放服务，请检查网络后重试。')
  }
  signal.throwIfAborted()
  if (response.status === 403) throw new ReplayClosed()
  if (response.status === 409) throw stale()
  if (response.status === 404) throw new ReplayFailure('该期暂不可回放，请选择已核实的历史期次。', reveal)
  if (!response.ok) throw new ReplayFailure('回放服务暂不可用，请稍后重试。')
  try {
    const body: ResponseBody = await response.json()
    signal.throwIfAborted()
    check((body.source === 'snapshot' || (!live && import.meta.env.MODE !== 'guest' && body.source === 'sample')) &&
      Number.isSafeInteger(body.generation) && body.generation > 0 &&
      typeof body.request_id === 'string' && typeof body.server_now === 'string')
    return parse(body, instant(body.server_now))
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof ReplayFailure) throw error
    throw new ReplayFailure('回放数据未通过校验，请稍后重试。')
  }
}

export function loadReplay(code: string, signal: AbortSignal): Promise<ReplayWindow> {
  return request(code, signal, null, (body, now) => {
    only(body, [...envelope, 'target', 'draws'])
    check('target' in body && Array.isArray(body.draws) && body.draws.length <= 100)
    const target = blankTarget(body.target, now)
    check(target.code === code)
    const history = body.draws.map(row => replayDraw(row, now))
    // The archive uses its own order. Issue numbers are opaque strings.
    const rows = [...history, target]
    const codes = new Set(rows.map(row => row.code))
    check(codes.size === rows.length && (!rows[0].previousCode || !codes.has(rows[0].previousCode)))
    if (!history.length) check(target.previousCode === null)
    for (let i = 1; i < rows.length; i++) {
      const previous = rows[i - 1], current = rows[i]
      check(previous.date < current.date && (current.gapBefore || current.previousCode === previous.code))
    }
    return { target, history, source: body.source, generation: body.generation, serverNow: body.server_now }
  })
}

export function revealReplay(data: ReplayWindow, signal: AbortSignal): Promise<{ draw: Draw; next: Draw | null }> {
  const { target, generation, source, serverNow } = data
  return request(target.code, signal, generation, (body, now) => {
    only(body, [...envelope, 'draw', 'next_target'])
    check('draw' in body)
    if (body.generation !== generation || body.source !== source || now < instant(serverNow)) throw stale()
    const result = replayDraw(body.draw, now)
    check(hasResult(result) && result.code === target.code && result.date === target.date &&
      result.previousCode === target.previousCode && result.gapBefore === target.gapBefore)
    const next = body.next_target == null ? null : blankTarget(body.next_target, now)
    if (next) {
      check(next.previousCode === target.code && !next.gapBefore && next.date > target.date &&
        next.code !== data.history[0]?.previousCode && !data.history.some(row => row.code === next.code))
    }
    return { draw: result, next }
  })
}
