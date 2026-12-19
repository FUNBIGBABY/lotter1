import type { components } from '../data/api.generated'

export type Spending = components['schemas']['PersonalSpending']
export type AgentMode = NonNullable<components['schemas']['SuggestionInput']['agent_mode']>

// These are the server's per-request reservations, in millionths of a yuan.
// A task ceiling is higher and never grants permission for another request.
export const modes = {
  quick: { label: '快速', reserve: 16384, task: 100000, timeout: 40000 },
  smart: { label: '智能', reserve: 32768, task: 100000, timeout: 40000 },
  deep: { label: '深度分析', reserve: 57344, task: 300000, timeout: 100000 },
} as const satisfies Record<AgentMode, object>

export function yuan(micro: number) {
  return '¥' + (micro / 1_000_000).toFixed(6).replace(/(\.\d\d\d*?)0+$/, '$1')
}

export function preview(mode: AgentMode, tools = false) {
  const { label, reserve, task } = modes[mode]
  const amount = tools && mode !== 'quick' ? '最多请求 2 次 · 最多预留 ' + yuan(reserve * 2) :
    '最多请求 1 次 · 预留 ' + yuan(reserve)
  return label + ' · ' + amount + '。单任务上限 ' + yuan(task) + '。'
}

export function available(s: Spending) {
  return Math.min(s.day_remaining, s.month_remaining)
}

export function canRepairPlan(mode: AgentMode, spending?: Spending | null) {
  if (mode === 'quick' || !spending || !validSpending(spending)) return false
  const { reserve, task } = modes[mode]
  return Math.min(task, available(spending)) >= reserve * 2
}

export function validSpending(s: Spending) {
  const fields: (keyof Spending)[] = [
    'day_limit', 'day_estimated', 'day_held', 'day_remaining', 'day_attempts',
    'month_limit', 'month_estimated', 'month_held', 'month_remaining', 'month_attempts',
    'legacy_attempts', 'legacy_estimated', 'legacy_held', 'pending',
  ]
  return fields.every(key => Number.isSafeInteger(s[key]) && s[key] >= 0) &&
    s.day_remaining === Math.max(0, s.day_limit - s.day_estimated - s.day_held) &&
    s.month_remaining === Math.max(0, s.month_limit - s.month_estimated - s.month_held) &&
    s.legacy_held <= s.day_held && s.day_held <= s.month_held &&
    s.day_estimated <= s.month_estimated && s.day_attempts <= s.month_attempts
}

export function budgetWarning(s: Spending) {
  const limits = []
  if (s.day_remaining <= s.day_limit / 5) limits.push('今日')
  if (s.month_remaining <= s.month_limit / 5) limits.push('本月')
  const warning = limits.length ? limits.join('和') + '预算已用或冻结至少 80%。' : ''
  return warning + (s.pending ? '有 ' + s.pending + ' 次费用待核实。' : '')
}
