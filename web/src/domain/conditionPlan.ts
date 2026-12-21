import type { components } from '../data/api.generated'
import type { Instruction } from './assistantCommands'
import { agentTextLimit, livePeriodPattern, periodCount, textProblem } from './assistantQuestion'
import { readRequest } from './assistantRequest'
import { planOrigin, reviewCoverage, scopeMismatch, unresolvedColor, unresolvedSubject } from './planScope'
import { previousUnavailable } from './assistantTools'
import { hasResult, type Draw } from './draw'
import { recentVerifiedRows } from './liveAnalysis'
import type { Draft } from './picker'
import { validSolveSpec } from './solveCheck'
import { solveIntent } from './solveIntent'

type Plan = components['schemas']['PlanReply']
type RepairReason = NonNullable<Plan['repair_reason']>
type Workflow = NonNullable<Plan['workflow']>
type Review = NonNullable<Plan['review']>
export type Interpretation = Pick<Plan, 'evidence' | 'periods'> & { corrected?: RepairReason; steps?: Workflow['steps'] }
export type PlanGapNotice = { summary: string; gaps: readonly string[] }
type Context = {
  history: readonly Draw[]
  all: readonly Draw[]
  draft: Draft
  previousCode: string | null
  includeWorkflow?: boolean
  includeReview?: boolean
  includeGaps?: boolean
  includeFailure?: boolean
}
export const invalidPlan = '未能核实 AI 整理的条件，未生成号码。'

// The final check may fail for a different reason from the first one.
// Only the server's bounded codes select these local messages.
const failures: Record<NonNullable<Plan['failure']>, string> = {
  format: 'AI 返回的条件格式有误',
  verification: '未能核实 AI 整理的条件',
  budget: '剩余预算不足，未发起纠错',
  limit: '纠错所需内容超过长度限制，未发起纠错',
}

const clarification: Record<NonNullable<Workflow['need']>, string> = {
  subject: '请写明每条要求适用于哪几注，例如第一注或每注。',
  count: '请写明要生成几注，一次可选 1 至 5 注。请核对分批数量和提到的注序是否与总数一致。',
  periods: '请写明参考最近几期，可选 1 至 100 期已核实开奖。单个红球的出现次数不能超过期数。',
  ball: '请写明红球或蓝球、要保留还是排除，以及具体号码。',
  conflict: '条件有冲突，请核对每注和整组必须满足的要求。',
  relation: '请调整各注之间的关系。目前支持蓝球各不相同，或限制任意两注最多重复几个红球。',
  task: '请单独描述新选号要求。查数、追问或改号请用发送键。',
  conditions: '请补齐每条要求的具体条件和数值，并说明哪些必须满足、哪些尽量满足。',
  unsupported: '这次要求无法完整转成新选号条件，请调整后再试。',
}

// Reconstruct the local work from the validated rules. Returned steps can
// confirm the plan but cannot select new actions or change their order.
function localSteps(spec: NonNullable<Plan['spec']>, periods: Plan['periods']) {
  const steps: Workflow['steps'] = []
  const frequency = spec.rules.some(rule => rule.kind === 'frequency')
  if (periods !== null || frequency) steps.push('sample')
  if (spec.rules.some(rule => rule.kind === 'avoid_previous')) steps.push('previous')
  if (frequency) steps.push('frequency')
  steps.push('solve', 'verify')
  return steps
}

// Never render provider text or attach it to the next request. This vocabulary
// describes the first check only, even when the second check failed elsewhere.
const repairHints: Record<RepairReason, string> = {
  schema: '首次返回的条件格式有误。',
  scope: '首次未能核实选号范围。请分别写明注数和期数。',
  target: '首次未能确定条件对应的注序。请写明每条要求适用于哪几注。',
  evidence: '首次有条件无法对应原话。请在同一句里写明对象和要求。',
  ball: '首次未能核实球色和球号。请检查保留或排除，以及哪些是必须或尽量满足。',
  measure: '首次未能核实形态和数值要求。请检查奇偶、大小、蓝球顺序、和值和跨度，以及哪些是必须或尽量满足。',
  conflict: '条件有冲突。请核对每注与整组的必选要求，尤其是必须保留和排除的号码。',
}

export const repairFocus: Record<RepairReason, string> = {
  schema: '各项条件和原话是否一致',
  scope: '生成注数和参考的开奖期数',
  target: '注序和每条条件适用的范围',
  evidence: '每条条件与原话是否一致',
  ball: '球色和球号，以及哪些要保留、哪些要排除',
  measure: '奇偶、大小、蓝球顺序、和值和跨度',
  conflict: '每注和整组的必选要求',
}

// The composer, network boundary and response review use the same policy.
// A nonempty problem always stops planning; the reason drives routing.
export function planAdmission(message: string, request = readRequest(message)) {
  if (!message.trim()) return { reason: 'empty', problem: '请先输入新选号的要求，例如「两注，各留三个奇数，蓝球不要重样」。' } as const
  const problem = textProblem(message, agentTextLimit)
  if (problem) return { reason: 'invalid', problem } as const
  if (request.localOnly) return { reason: 'local', problem: '已按要求留在本机。请用发送键查询或按条件选号。' } as const
  if (request.declined) return { reason: 'declined', problem: '本次不选号，未发送给 AI。查数或分析请用发送键。' } as const
  if (request.unified && unresolvedColor(request.line)) {
    return { reason: 'color', problem: '请确认球色，要选红球还是蓝球？' } as const
  }
  if (unresolvedSubject(request.line)) return { reason: 'subject', problem: '请先明确条件适用于哪几注，未发送给 AI。' } as const
  const origin = planOrigin(request.line, request.unified)
  if (request.repeatOnly || origin === 'prior') {
    return { reason: 'prior', problem: '理解条件只用于新选号。要沿用条件或改号，请用发送键。' } as const
  }
  return { reason: origin, problem: '' } as const
}

export function planProblem(message: string) {
  return planAdmission(message).problem
}

function exactKeys(value: object, keys: string[]) {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

function verbatim(message: string, quote: string) {
  return typeof quote === 'string' && !!quote.trim() && [...quote].length <= 160 &&
    !/\p{Cs}/u.test(quote) && message.includes(quote)
}

function validReview(message: string, review: Plan['review'], count: number): review is Review {
  if (!review || !exactKeys(review, ['facts', 'complete']) || typeof review.complete !== 'boolean' ||
      !Array.isArray(review.facts) || review.facts.length > 40) return false
  if (!review.facts.length) return !review.complete
  return review.facts.every(fact => fact && exactKeys(fact, ['rule', 'quote']) && verbatim(message, fact.quote) &&
    fact.rule && exactKeys(fact.rule, ['kind', 'target', 'values', 'soft'])) &&
    validSolveSpec({ count, rules: review.facts.map(fact => fact.rule) })
}

export function planRows(periods: number | null, { all, history }: Pick<Context, 'all' | 'history'>) {
  if (periods !== null) return recentVerifiedRows(all, periods)
  return history.some(d => d.resultState === 'verified' && hasResult(d)) ? history : '当前范围暂无已核实的开奖，请先调整期数。'
}

type ReviewResult = ReturnType<typeof checkProposal>
export function reviewPlan(message: string, reply: Plan, ctx: Context & { includeGaps?: false }, repair?: boolean): ReviewResult
export function reviewPlan(message: string, reply: Plan, ctx: Context, repair?: boolean): ReviewResult | PlanGapNotice
export function reviewPlan(message: string, reply: Plan, ctx: Context, repair = false) {
  const problem = planProblem(message)
  if (problem) return problem
  const fields = ['request_id', 'status', 'spec', 'periods', 'evidence']
  if (repair) fields.push('requests', 'repair_reason')
  if (ctx.includeWorkflow) fields.push('workflow')
  if (ctx.includeReview) {
    if (!ctx.includeWorkflow) return invalidPlan
    fields.push('review')
  }
  if (ctx.includeGaps) {
    if (!ctx.includeReview) return invalidPlan
    fields.push('gaps')
  }
  if (ctx.includeFailure) {
    if (!ctx.includeGaps) return invalidPlan
    fields.push('failure')
  }
  if (!reply || !exactKeys(reply, fields) || !Array.isArray(reply.evidence)) return invalidPlan
  const { requests, repair_reason: reason } = reply
  const gaps = ctx.includeGaps ? reply.gaps : undefined
  const failure = ctx.includeFailure ? reply.failure : null
  if (ctx.includeGaps && (!Array.isArray(gaps) || gaps.length > 3 || (gaps.length && reply.status !== 'clarify') ||
      new Set(gaps).size !== gaps.length || ![...gaps].every(quote => verbatim(message, quote)))) return invalidPlan
  if (repair && ((requests !== 1 && requests !== 2) ||
      (reason !== null && (typeof reason !== 'string' || !Object.hasOwn(repairHints, reason))) ||
      (requests === 2 && (!reason || reason === 'conflict')) ||
      (requests === 1 && reason && reply.status !== 'clarify'))) return invalidPlan
  if (ctx.includeFailure && failure !== null && (
      typeof failure !== 'string' || !Object.hasOwn(failures, failure) ||
      reply.status !== 'clarify' || reply.workflow?.need !== 'conditions' || reason === 'conflict' ||
      ((failure === 'budget' || failure === 'limit') && (!repair || requests !== 1)))) return invalidPlan

  const result = checkProposal(message, reply, ctx, reason ?? undefined)
  if (typeof result !== 'string') return result
  const receipt = repair || ctx.includeWorkflow ? '已请求 DeepSeek ' + (requests ?? 1) + ' 次。' : ''
  if (reply.status === 'ready' || result === invalidPlan) {
    // The first failure is not evidence for why the final proposal failed locally.
    if (ctx.includeFailure) return receipt + result + '输入已保留。'
    return receipt + (reason ? repairHints[reason] : '') + result
  }
  let summary = receipt
  if (failure || (gaps?.length && reply.workflow?.need === 'conditions')) {
    // A quoted item can be missing, mistranslated or outside the approved edit.
    // A format or budget failure takes precedence over this more general notice.
    if (requests === 2 && gaps?.length && (!failure || failure === 'verification')) {
      summary += '纠错后仍有条件未能核实，'
    } else if (failure) {
      summary += (requests === 2 ? '纠错后，' : '') + failures[failure] + '，'
    }
    summary += '未生成号码。输入已保留。'
  } else {
    if (reason && !ctx.includeFailure) {
      if (requests === 2) summary += '纠错后仍需你确认。'
      if (!ctx.includeWorkflow) return summary + repairHints[reason] + '未生成号码。'
      summary += '首次未能核实' + repairFocus[reason] + '。'
    }
    summary += result
  }
  // Keep quotations separate from the summary shown outside the chat.
  return gaps?.length ? { summary, gaps: [...gaps] } : summary
}

function checkProposal(message: string, reply: Plan, ctx: Context, corrected?: RepairReason):
  { instruction: Instruction; rows: readonly Draw[]; focus?: readonly boolean[] } | string {
  const { spec, evidence, periods, status, workflow, review } = reply
  if (ctx.includeWorkflow && (!workflow || !exactKeys(workflow, ['steps', 'need']) ||
      !Array.isArray(workflow.steps))) return invalidPlan
  if (status !== 'ready') {
    if (ctx.includeReview && review !== null) return invalidPlan
    if (spec !== null || periods !== null || evidence.length || (status !== 'clarify' && status !== 'unsupported')) return invalidPlan
    if (workflow) {
      const { need, steps } = workflow
      if (steps.length || typeof need !== 'string' || !Object.hasOwn(clarification, need)) return invalidPlan
      return clarification[need] + '未生成号码。'
    }
    if (status === 'clarify') return 'AI 还没弄清全部条件。请补充注数、球色或限制，核对冲突后再试。未生成号码。'
    return '这次要求无法完整转成新选号条件。请调整要求，查数、追问和改号可用发送键。'
  }
  if (!spec || !validSolveSpec(spec) || !exactKeys(spec, ['count', 'rules']) ||
      spec.rules.some(r => !exactKeys(r, ['kind', 'target', 'values', 'soft'])) ||
      evidence.length !== spec.rules.length || evidence.some(q => !verbatim(message, q)) ||
      (ctx.includeReview && !validReview(message, review, spec.count)) ||
      (periods !== null && (!Number.isInteger(periods) || periods < 1 || periods > 100))) return invalidPlan

  if (periods !== null && spec.rules.some(r => r.kind === 'frequency' && !r.soft && r.values[1] > periods)) {
    return invalidPlan + '必须达到的出现次数不能超过参考期数。'
  }
  const steps = localSteps(spec, periods)
  if (workflow && (workflow.need !== null || workflow.steps.length !== steps.length ||
      steps.some((step, i) => workflow.steps[i] !== step))) return invalidPlan + '本机执行计划与选号条件不一致。'
  const request = readRequest(message)
  // The shortcut parser is a command interpreter. Its implicit defaults
  // must not override the source-backed reading of a natural question.
  const known = ctx.includeReview ? undefined : solveIntent(message, request)
  const needsPrevious = steps.includes('previous')
  const sampleText = needsPrevious ? request.line.replace(/(?:上[一1]?期|前[一1]期)/g, '') : request.line
  const mismatch = scopeMismatch(request.line, spec, evidence, {
    known: typeof known === 'object' ? known : undefined, reviewed: !!review,
  })
  if (mismatch) return invalidPlan + mismatch
  const focus = review ? reviewCoverage(spec, evidence, review) : undefined
  if (typeof focus === 'string') return invalidPlan + focus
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
  return { rows, ...(focus && { focus }), instruction: {
    action: 'ask', label: message, draft: { ...ctx.draft, pick: ctx.draft.locked }, localOnly: true,
    ...(spec.count > 1 && { count: spec.count }),
    solve: { spec, previous, interpretation: { evidence, periods, ...(corrected && { corrected }), ...(workflow && { steps }) } },
  } }
}
