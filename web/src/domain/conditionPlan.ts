import type { components } from '../data/api.generated'
import type { Instruction } from './assistantCommands'
import { isBallEdit } from './assistantFollow'
import { agentTextLimit, livePeriodPattern, periodCount, textProblem } from './assistantQuestion'
import { readRequest } from './assistantRequest'
import { ballClauses } from './ballClauses'
import { previousUnavailable } from './assistantTools'
import { hasResult, type Draw } from './draw'
import { recentVerifiedRows } from './liveAnalysis'
import type { Draft } from './picker'
import { validSolveSpec } from './solveCheck'
import { solveIntent, type SolveSpec } from './solveIntent'

type Plan = components['schemas']['PlanReply']
type Rule = SolveSpec['rules'][number]
export type Interpretation = Pick<Plan, 'evidence' | 'periods'>
type Context = { history: readonly Draw[]; all: readonly Draw[]; draft: Draft; previousCode: string | null }
export const invalidPlan = '未能核实 AI 整理的条件，未生成号码。请检查注数、期数和各项要求。'

export function planProblem(message: string) {
  if (!message.trim()) return '请先输入新选号的要求，例如「两注，各留三个奇数，蓝球不要重样」。'
  const problem = textProblem(message, agentTextLimit)
  if (problem) return problem
  const request = readRequest(message)
  if (request.localOnly) return '已按要求留在本机。请用发送键查询或按条件选号。'
  if (request.declined) return '本次不选号，未发送给 AI。查数或分析请用发送键。'
  if (request.repeatOnly || isBallEdit(message)) return '理解条件只用于新选号。要沿用条件或改号，请用发送键。'
  return ''
}

// Compare independent, already understood facts. Unrecognized wording must
// not require a successful local parse before the interpreter may help.
function equivalent(rule: Rule, other: Rule) {
  if (rule.kind !== other.kind || rule.target !== other.target || rule.soft !== other.soft) return false
  if (rule.kind === 'sum' || rule.kind === 'span') {
    const [lo, hi] = rule.kind === 'sum' ? [21, 183] : [5, 32]
    return Math.max(lo, rule.values[0]) === Math.max(lo, other.values[0]) &&
      Math.min(hi, rule.values[1]) === Math.min(hi, other.values[1])
  }
  return rule.values.length === other.values.length && rule.values.every((n, i) =>
    /^(?:avoid|keep)_/.test(rule.kind) ? other.values.includes(n) : other.values[i] === n)
}

function preservesKnownRules(known: SolveSpec, spec: SolveSpec) {
  if (known.count !== spec.count) return false
  return known.rules.every(rule => {
    // Keeping red balls and excluding either colour are intersections. The
    // interpreter may split a list into multiple rules or combine them.
    if (['keep_red', 'avoid_red', 'avoid_blue'].includes(rule.kind)) {
      return rule.values.every(n => spec.rules.some(r => r.kind === rule.kind && r.target === rule.target &&
        r.soft === rule.soft && r.values.includes(n)))
    }
    return spec.rules.some(r => equivalent(rule, r))
  })
}

// A partial parse identifies colour, polarity and values, but has no
// information about scope. Only the complete solver parse above can compare
// targets. For a partial parse, check each fact against the proposal.
function coversBallFacts(line: string, spec: SolveSpec, evidence: string[]) {
  const parsed = ballClauses(line)
  if (typeof parsed === 'string') return true
  return parsed.rules.every(({ blue, exclude, values }) => {
    const kind = blue ? exclude ? 'avoid_blue' : 'keep_blue' : exclude ? 'avoid_red' : 'keep_red'
    return values.every(n => spec.rules.some((r, i) => {
      if (r.kind !== kind || !r.values.includes(n)) return false
      if (r.soft && !/尽量|尽可能|希望|最好|优先|偏好|如果|可以|倾向/.test(evidence[i])) return false
      return kind !== 'keep_blue' || r.values.length === 1 || /任选|或/.test(evidence[i])
    }))
  })
}

function exactKeys(value: object, keys: string[]) {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

export function planRows(periods: number | null, { all, history }: Pick<Context, 'all' | 'history'>) {
  if (periods !== null) return recentVerifiedRows(all, periods)
  return history.some(d => d.resultState === 'verified' && hasResult(d)) ? history : '当前范围暂无已核实的开奖，请先调整期数。'
}

export function reviewPlan(message: string, reply: Plan, ctx: Context):
  { instruction: Instruction; rows: readonly Draw[] } | string {
  const problem = planProblem(message)
  if (problem) return problem
  if (!reply || !exactKeys(reply, ['request_id', 'status', 'spec', 'periods', 'evidence']) ||
      !Array.isArray(reply.evidence)) return invalidPlan
  const { spec, evidence, periods, status } = reply
  if (status !== 'ready') {
    if (spec !== null || periods !== null || evidence.length) return invalidPlan
    if (status === 'clarify') return 'AI 还没弄清全部条件。请补充注数、球色或限制，核对冲突后再试。未生成号码。'
    if (status === 'unsupported') return '这次要求无法完整转成新选号条件。请调整要求，查数、追问和改号可用发送键。'
    return invalidPlan
  }
  if (!spec || !validSolveSpec(spec) || !exactKeys(spec, ['count', 'rules']) ||
      spec.rules.some(r => !exactKeys(r, ['kind', 'target', 'values', 'soft'])) ||
      evidence.length !== spec.rules.length || evidence.some(q =>
        typeof q !== 'string' || !q.trim() || [...q].length > 160 || !message.includes(q)) ||
      (periods !== null && (!Number.isInteger(periods) || periods < 1 || periods > 100))) return invalidPlan

  const request = readRequest(message)
  const known = solveIntent(message, request)
  const needsPrevious = spec.rules.some(r => r.kind === 'avoid_previous')
  const sampleText = needsPrevious ? request.line.replace(/(?:上[一1]?期|前[一1]期)/g, '') : request.line
  if (typeof known === 'object') {
    if (!preservesKnownRules(known, spec)) return invalidPlan
  } else {
    if (request.count != null && request.count !== spec.count) return invalidPlan
    if (!coversBallFacts(request.line, spec, evidence)) return invalidPlan
  }
  for (const match of sampleText.matchAll(livePeriodPattern)) {
    if (periodCount(match[1]) !== periods) return invalidPlan
  }
  const rows = planRows(periods, ctx)
  if (typeof rows === 'string') return rows
  const previous = needsPrevious ? ctx.all.at(-1) : undefined
  if (needsPrevious && (!previous || previous.code !== ctx.previousCode ||
      previous.resultState !== 'verified' || !hasResult(previous))) return previousUnavailable
  // No model answer, candidates or actions are accepted. The existing local
  // solver must still be approved and its receipt independently verified.
  return { rows, instruction: {
    action: 'ask', label: message, draft: { ...ctx.draft, pick: ctx.draft.locked }, localOnly: true,
    ...(spec.count > 1 && { count: spec.count }), solve: { spec, previous, interpretation: { evidence, periods } },
  } }
}
