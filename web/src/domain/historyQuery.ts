import type { components } from '../data/api.generated'
import { isBallEdit } from './assistantFollow'
import { livePeriodPattern, textProblem } from './assistantQuestion'
import type { Draw } from './draw'
import { continuesAnalysis, liveQuestionRows } from './liveAnalysis'
import { comparisonFocus, comparisonInput, comparisonRows, type PeriodComparison } from './periodComparison'
import { shapeMetric, type TrendQuery } from './trendQuery'
import { trendStats } from './trendStats'

export type HistoryQuery = components['schemas']['HistoryQuery']
export type HistoryRequest = { query: HistoryQuery; rows: readonly Draw[]; baseline?: readonly Draw[] }
type Previous = HistoryRequest | PeriodComparison
type Metric = HistoryQuery['metric']

const otherTask = /本机|本地|免费|选号|选球|生成|预测|推荐|补齐|[注组]|策略|偏好|记住|忘记|生日|排除|保留|避开|锁定|手选|试选|草稿|已存|号码单|候选|查重|重合|怎么选|下(?:一)?期/
const optOut = /(?:不用|不要|不想|不需|不必|别|无需)(?:再)?(?:让|用|调用)?(?:AI|DeepSeek|分析|解读)/i
export function localHistoryOnly(line: string) {
  return (optOut.test(line) || /本机|本地|免费/.test(line)) &&
    /AI|DeepSeek|期|开奖|走势|统计|频次|遗漏|重号|冷热|出现/i.test(line)
}
const provider = /AI|DeepSeek/i
const analysis = /解读|分析|解释/
const generic = /^(?:请|请你|帮我|给我|让|用|再|继续|详细|深入|AI|DeepSeek|对|把|刚才|上面|这两段|这个|这些|的|对比|比较|结果)*(?:解读|分析|解释)(?:一下|看看|吗|呢|吧|原因|这两段|刚才的对比|对比结果)*[。!?]*$/i
const followFocus = /^(?:那么?|再看|看看)?(?:[红蓝]球?\d*的?)?(?:遗漏|冷热|重号|频次|频率|升温|降温)(?:呢|如何|怎么样)[。!?]*$/
export function historyFollowUp(text: string) {
  const { line } = comparisonInput(text)
  return generic.test(line) || continuesAnalysis(line) || followFocus.test(line)
}
const numberHint = '请一次指定一个号码和球色，例如「红球 08」。单号只支持频次或遗漏。'

function requestedMetric(line: string): Metric | undefined {
  if (/逐期|开奖(?:明细|详情|列表)|每期(?:的)?开奖号码|开了什么|开出什么/.test(line)) return 'draws'
  const omission = /遗漏|未开|未出|没(?:有)?[开出]|上次开/.test(line.replaceAll('有没有', '是否'))
  const repeat = /重号|重码|重复号/.test(line)
  const frequency = /冷热|热冷|[冷热][门号球]|最[冷热]|频次|频率|升温|降温|高频|低频|出现率/.test(line)
  if ([omission, repeat, frequency].filter(Boolean).length > 1) return 'overview'
  if (repeat) return 'repeat'
  if (omission) return 'omission'
  if (frequency || /出现|次数|几次|多少次|开得最|开过|出过/.test(line)) return 'frequency'
  if (/开奖号码|开奖结果/.test(line)) return 'draws'
}

function pairedRows(input: ReturnType<typeof comparisonInput>, all: readonly Draw[], previous?: Previous) {
  if (!previous?.baseline) return comparisonRows(input, all)
  const bounds = (rows: readonly Draw[]) => ({ first: rows[0].code, last: rows.at(-1)!.code, size: rows.length })
  const recent = 'recent' in previous ? previous.recent : bounds(previous.rows)
  const baseline = 'recent' in previous ? previous.baseline : bounds(previous.baseline)
  const prior = { recent, baseline, adjacent: recent.last !== baseline.last }
  if (input.ranges.length) return comparisonRows(input, all, prior)
  // A colour/metric follow-up keeps the original end, even when an older
  // pair was reopened after more draws were loaded.
  const end = all.findIndex(row => row.code === recent.last)
  const pair = comparisonRows(input, all.slice(0, end + 1), prior)
  if (typeof pair === 'string' || pair.latest[0].code !== recent.first ||
    pair.earlierRows[0].code !== baseline.first || pair.earlierRows.at(-1)?.code !== baseline.last) {
    return '上次对比的期次已变化，请重新指定两个范围。'
  }
  return pair
}

function sampleProblem(rows: readonly Draw[], metric: Metric) {
  const stats = trendStats(rows)
  if (!stats) return '期次顺序或范围无效，请核对开奖历史。'
  if (!stats.verified) return '所选范围没有已核实的开奖，请调整范围。'
  if (metric === 'draws' && (rows.length > 5 || stats.skipped)) {
    return '逐期解读最多可查 5 期，且每期都需有已核实的开奖。请缩小或调整范围。'
  }
  if (metric === 'repeat' && !stats.summary?.comparableDraws) {
    return '缺少连续两期已核实的开奖，无法统计重号，请调整范围。'
  }
}

// Only an explicit interpretation or a short follow-up to that interpretation
// opts into the history tool. Local lookups and comparisons remain local.
export function historyRoute(text: string, visible: readonly Draw[], all: readonly Draw[], previous?: Previous, local?: TrendQuery):
HistoryRequest | string | undefined {
  const input = comparisonInput(text)
  const { line, ranges, rest } = input
  const shape = shapeMetric(line)
  if (!line || otherTask.test(line) || optOut.test(line) || isBallEdit(line) || (shape && shape !== 'repeat')) return
  const explicit = provider.test(line) || analysis.test(line)
  if (!previous && local && explicit && generic.test(line)) {
    if (local.pair) return '请指定要解读的一个号码和球色。'
    if (local.kind === 'overlap' || (local.kind === 'shape' && local.metric !== 'repeat')) {
      return '本次解读支持开奖频次、遗漏、重号或逐期开奖，请重新指定指标和范围。'
    }
    const metric = local.kind === 'shape' ? 'repeat' : local.kind
    previous = { rows: local.rows, query: { metric, baseline: null, number: local.ball?.number ?? null,
      color: local.ball?.color ?? local.color ?? 'both' } }
  }
  const follow = previous && (explicit && generic.test(line) ||
    'query' in previous && (continuesAnalysis(line) || followFocus.test(line))) ? previous : undefined
  if (!follow && !explicit) return

  const requested = requestedMetric(line)
  const sampled = ranges.length || line.search(livePeriodPattern) >= 0 || /\d{7}期/.test(line)
  if (!follow && !sampled) {
    if (/什么是|是什么|什么意思|怎么算|如何计算|如何理解/.test(line)) return
    if (!requested && !/历史|统计/.test(line) && !(provider.test(line) && /走势|开奖|红球|蓝球/.test(line))) return
  }
  const problem = textProblem(text)
  if (problem) return problem
  if (follow && 'recent' in follow && follow.shape) {
    return '上次对比含形态统计。请单独指定范围和解读指标，例如「解读近 10 期和前 10 期的重号」。'
  }

  const subject = rest.replace(/第?\d{7}期?(?:(?:至|到|[-~—–])第?\d{7}期?)?/g, '').replace(livePeriodPattern, '')
  const focus = comparisonFocus(subject)
  if (typeof focus === 'string') return focus
  const prior = follow && ('query' in follow ? follow.query : { ...follow, metric: 'frequency' as const })
  const target = /红|蓝/.test(subject) ? focus : prior
  const color = target?.color ?? 'both'
  const number = target?.number ?? null
  const metric = requested ?? prior?.metric ?? (color !== 'both' || number !== null ? 'frequency' : 'overview')
  if (number !== null && (color === 'both' || !['frequency', 'omission'].includes(metric))) return numberHint

  const compare = ranges.length > 1 || follow?.baseline
  if (metric === 'draws' && (compare || color !== 'both')) return '逐期解读请指定一个范围，查询完整的红蓝球开奖结果。'
  let rows: readonly Draw[], baseline: readonly Draw[] | undefined
  if (compare) {
    const pair = pairedRows(input, all, follow)
    if (typeof pair === 'string') return pair
    rows = pair.latest
    baseline = pair.earlierRows
  } else {
    const single = liveQuestionRows(text, follow && 'rows' in follow ? follow.rows : visible, all)
    if (typeof single === 'string') return single
    rows = single
  }
  const unavailable = sampleProblem(rows, metric) || (baseline && sampleProblem(baseline, metric))
  if (unavailable) return unavailable
  const bounds = baseline ? { from_issue: baseline[0].code, to_issue: baseline.at(-1)!.code } : null
  return { query: { metric, color, number, baseline: bounds }, rows, baseline }
}
