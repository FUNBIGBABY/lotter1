import { unifiedEntry } from '../trialModes'
import { routeAssistant, type AssistantContext } from './assistantIntent'
import { readRequest } from './assistantRequest'
import { planAdmission } from './conditionPlan'
import type { PlanChange } from './planChange'
import type { RecallQuery } from './planRecall'
import { groupedSelection } from './planScope'

type Composer = {
  text: string
  line: string
  view?: string
  change?: PlanChange
  recall?: RecallQuery
  planner: boolean
  blocked: string
}

const newOnly = '理解条件只处理独立的新选号。查询、回看或修改请用发送键。'
const cancelQuote = '理解条件只处理新选号，请先取消引用。'
const separate = '请分别说明新选号和要引用的旧方案，并指定组号或版本。'
export const localHelp = '未发送给 AI。可查本机统计，或写明注数和条件，例如「两注，每注三奇三偶」。'

// Decide once per render, including the three local handlers which used to
// intercept submit independently of the command parser and its preview.
export function assistantEntry(input: Composer, ctx: AssistantContext, enabled = unifiedEntry) {
  const { line, view, change, recall } = input
  const message = input.text.trim()
  const request = readRequest(message, enabled)
  const route = routeAssistant(line, ctx, line.trim() === message ? request : readRequest(line, enabled))
  const instruction = route.kind === 'instruction' && typeof route.value === 'object' ? route.value : undefined
  const gate = planAdmission(message, request)
  const plannerProblem = gate.problem || (ctx.selected ? cancelQuote : '')
  const base = { route, plannerProblem }
  const ordinary = { ...base, action: 'route' } as const
  const local = (action: 'view' | 'change' | 'recall', preview: string) =>
    ({ route, action, preview, plannerProblem: plannerProblem || (enabled ? newOnly : '') })
  const stop = (reason: 'blocked' | 'needInput', notice: string) =>
    ({ route, action: 'notice', reason, notice, plannerProblem: plannerProblem || notice,
      preview: reason === 'blocked' ? '本次未发送' : '还需确认条件' } as const)
  const plan = () => {
    if (plannerProblem) return stop('needInput', plannerProblem)
    if (!input.planner || input.blocked) return stop('blocked', (input.blocked || '当前无法使用 AI 理解条件') + '。' + localHelp)
    return { ...base, action: 'plan', preview: 'AI 理解条件 · 确认后才外发' } as const
  }

  if (enabled && message) {
    if (gate.reason === 'color' || (gate.reason === 'subject' && request.wants)) return stop('needInput', gate.problem)
    if (request.declined && /^(?:只(?:想|要)?(?:查|查询|统计))?[,;。!?]*$/.test(request.lookupText)) {
      return stop('needInput', '本次不选号。请写明要查询的指标和期数。')
    }
    // A proven in-message amendment is a new task even if a partial
    // ordinal triggered an edit hint. Never override an explicit quote.
    if (gate.reason === 'revision') {
      if (request.repeating || /记住|号码单|偏好记忆|历史方案|撤销上次|回看|高亮/.test(request.line)) return stop('needInput', separate)
      return plan()
    }
    if (change?.kind === 'edit' && ctx.selected === null && !change.group) {
      return stop('needInput', '已取消引用，请指定要修改的多注方案组号。')
    }
    if (request.wants && gate.reason === 'prior' && !request.repeating && !request.reset &&
        !instruction?.follow && !change?.position && !recall && !view) return stop('needInput', separate)
  }
  if (view) return local('view', view)
  if (change) return local('change', '本机版本操作 · 免费')
  if (recall && !instruction?.solve) return local('recall', '本机回看 · 不计费')
  if (!enabled || !message) return ordinary

  // Keep explicit commands, signed continuations, read-only tasks and
  // preference operations on their existing handlers. Planning has no
  // access to their context and must not stand in for them.
  const independent = request.wants && !request.declined && !request.repeating && !request.reset &&
    !/记住|记忆|我的偏好|长期偏好|偏好记忆|策略|生日|号码单|查重|已存|补齐|补全/.test(request.line)
  if (!independent || instruction?.tool || instruction?.follow || instruction?.historyRequest ||
      (route.kind === 'strategy' && typeof route.value !== 'string') || route.kind === 'preference' || route.kind === 'ranking') {
    return { ...ordinary, plannerProblem: plannerProblem || newOnly }
  }
  if (gate.reason === 'invalid') return stop('blocked', gate.problem)
  if (request.count != null && !(request.count >= 1 && request.count <= 5)) {
    return stop('blocked', '请核对注数，一次可生成 1 至 5 注。')
  }
  if (instruction?.solve) return ordinary
  if (route.kind === 'instruction' && typeof route.value === 'string') {
    if (route.reason === 'invalid') return stop('blocked', route.value)
    if (!request.localOnly && (route.reason === 'unparsed' ||
        route.reason === 'quantity' && groupedSelection(request.line))) return plan()
    if (route.reason === 'incomplete' || route.reason === 'quantity') return ordinary
  }
  if (request.localOnly) return stop('blocked', localHelp)
  // An unconstrained chat answer or a shape statistic cannot enforce a
  // group distribution. Require positive evidence of a new conditional pick.
  const conditional = /每[张注组份套]|第.+[注张份套]|[奇偶]|单双|大小|连号|和值|跨度|互异|重合|分别|各自|[红蓝]球?.*(?:都|各|不要重|不重|一样|不同|撞车)/.test(request.line)
  if (conditional && (route.kind === 'lookup' || instruction?.action === 'ask' && !instruction.fromPreference)) return plan()
  return ordinary
}
