import { instant } from './drawApi'
import type { components } from './api.generated'

export type DrawUpdate = components['schemas']['DrawUpdate']

export const updateLabels = {
  ok: '已核实',
  offline: '更新失败，保留上次数据',
  review: '部分开奖待核验',
  waiting: '等待更新',
  updating: '正在核验',
}

// This only reads the local scheduler. The browser never fetches external draw data.
export async function readDrawUpdate(signal: AbortSignal): Promise<DrawUpdate> {
  const response = await fetch('/api/v1/draw-update', {
    signal, cache: 'no-store', credentials: 'omit', redirect: 'error',
  })
  if (!response.ok) throw new Error('无法读取开奖更新状态')
  const state: DrawUpdate = await response.json()
  if (!state || !Number.isSafeInteger(state.generation) || state.generation < 0 ||
    (state.generation === 0 && (state.status === 'ok' || state.verified_count || state.latest_code !== null)) ||
    !Number.isSafeInteger(state.verified_count) || state.verified_count < 0 ||
    (state.latest_code !== null && (typeof state.latest_code !== 'string' || !/^\d{7}$/.test(state.latest_code))) ||
    typeof state.status !== 'string' || !Object.hasOwn(updateLabels, state.status) ||
    !Array.isArray(state.issues) || !state.issues.every(issue => typeof issue === 'string') ||
    !Array.isArray(state.sources) || state.sources.length !== 2 ||
    !state.sources.includes('广西福彩') || !state.sources.includes('上海福彩')) {
    throw new Error('开奖更新状态异常')
  }
  for (const date of [state.checked_at, state.last_success_at, state.next_check_at]) {
    if (date !== null) instant(date)
  }
  return state
}
