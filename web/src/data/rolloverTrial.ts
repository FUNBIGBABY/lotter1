// Development-only adapter. Exercise the same read, validation, rollover and
// write paths as the API without changing the local service or the system clock.
import { createPreviewClock, events } from '../../../fixtures/preview-clock'
import scenarios from '../../../fixtures/scenarios.json'
import './rolloverTrial.css'
import { hasResult, type Draw } from '../domain/draw'
import type { components } from './api.generated'

type Api = components['schemas']
const steps = [
  { time: events.cutoff - 1, generation: 1, label: '模拟截止' },
  { time: events.cutoff, generation: 1, label: '模拟开奖' },
  { time: events.delayedPublication, generation: 2, label: '模拟更正' },
  { time: events.correction, generation: 3, label: '重新演练' },
]
const key = 'shicai-rollover-stage'
let step = 0
try {
  const value = Number(sessionStorage.getItem(key))
  if (Number.isInteger(value) && value > 0 && value < steps.length) step = value
} catch { /* The timeline still works without session storage. */ }

export function stage() {
  return {
    label: steps[step].label,
    example: step === 0 ? scenarios.a12Pick : undefined,
    canUpdateResult: step === 1 || step === 2,
  }
}

export function advance() {
  const restart = step === steps.length - 1
  if (restart && !window.confirm('从模拟截止前重新开始？已保存的演练号码会保留，未保存的内容将丢失。')) return false
  step = restart ? 0 : step + 1
  try { sessionStorage.setItem(key, String(step)) } catch { /* In-memory trial. */ }
  if (restart) location.reload()
  return !restart
}

function issue(draw: Draw, revisionTime?: number): Api['Issue'] {
  const verified = hasResult(draw)
  const checkedAt = revisionTime === undefined ? draw.date + 'T22:00:00+08:00' : new Date(revisionTime).toISOString()
  return {
    code: draw.code, previous_code: draw.previousCode, draw_date: draw.date, gap_before: false,
    result_state: verified ? 'verified' : 'pending', result_checked_at: verified ? checkedAt : null,
    version: !verified ? null : revisionTime === events.correction ? 2 : 1,
    reds: [...draw.reds], blue: draw.blue, schedule_state: 'pending', selection_from: null, cutoff_at: null,
  }
}

export function trialRequest(url: string): Api['State'] | Api['Draws'] {
  const { time, generation } = steps[step]
  const { history, next } = createPreviewClock(time).snapshot()
  const meta = { generation, source: 'sample' as const, request_id: crypto.randomUUID() }
  // Only the last sample has a delayed publication and subsequent revision.
  const draws = history.map(draw => issue(draw,
    time >= events.delayedPublication && draw.code === next.previousCode ? time : undefined))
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
