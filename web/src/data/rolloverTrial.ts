// Development-only adapter. Exercise the same read, validation, rollover and
// write paths as the API without changing the local service or the system clock.
import { createPreviewClock, events } from '../../../fixtures/preview-clock'
import { hasResult, type Draw } from '../domain/draw'
import type { components } from './api.generated'

type Api = components['schemas']
const steps = [events.cutoff - 1, events.cutoff, events.delayedPublication]
const key = 'shicai-rollover-stage'
let step = 0
try {
  const value = Number(sessionStorage.getItem(key))
  if (Number.isInteger(value) && value > 0 && value < steps.length) step = value
} catch { /* The timeline still works without session storage. */ }

export function label() {
  return ['模拟截止', '模拟开奖', '重新演练'][step]
}

export function advance() {
  const restart = step === steps.length - 1
  if (restart && !window.confirm('从模拟截止前重新开始？已保存的演练号码会保留，未保存的内容将丢失。')) return false
  step = restart ? 0 : step + 1
  try { sessionStorage.setItem(key, String(step)) } catch { /* In-memory trial. */ }
  if (restart) location.reload()
  return !restart
}

function issue(draw: Draw): Api['Issue'] {
  const verified = hasResult(draw)
  return {
    code: draw.code, previous_code: draw.previousCode, draw_date: draw.date, gap_before: false,
    result_state: verified ? 'verified' : 'pending', version: verified ? 1 : null,
    reds: [...draw.reds], blue: draw.blue, schedule_state: 'pending', selection_from: null, cutoff_at: null,
  }
}

export function trialRequest(url: string): Api['State'] | Api['Draws'] {
  const time = steps[step]
  const { history, next } = createPreviewClock(time).snapshot()
  const meta = { generation: step === 2 ? 2 : 1, source: 'sample' as const, request_id: crypto.randomUUID() }
  const draws = history.map(issue)
  if (url.startsWith('/api/v1/draws?')) return { ...meta, current_code: next.code, draws }
  if (url !== '/api/v1/state') throw new Error('未知的演练请求')
  const cutoff = new Date(events.cutoff).toISOString()
  return {
    ...meta, server_now: new Date(time).toISOString(),
    current_issue: {
      ...issue(next), schedule_state: 'verified',
      selection_from: step ? cutoff : new Date(events.cutoff - 2 * 86400000).toISOString(),
      cutoff_at: step ? next.date + 'T17:00:00+08:00' : cutoff,
    },
    history_count: draws.length, history_from: draws[0].code, history_to: draws.at(-1)!.code,
    latest_draw: [...draws].reverse().find(draw => draw.result_state === 'verified') ?? null,
    pending_issues: draws.filter(draw => draw.result_state === 'pending'),
  }
}
