import type { Reference } from './assistantFollow'
import { queryDelta } from './assistantRequest'
import { livePeriodPattern, periodCount, textProblem } from './assistantQuestion'
import { hasResult, type Draw } from './draw'
import { shapeMetric, type TrendQuery } from './trendQuery'
import { trendStats } from './trendStats'

export type Bounds = { from: string; to: string }

const compact = (s: string) => s.normalize('NFKC').replace(/\s/g, '').replace(/[。!?]+$/, '')
const spanPattern = /(?<!\d)第?(\d{7})期?(?:至|到|[-~—–])第?(\d{7})期?(?!\d)/g
const hint = '请指定一个有效的样本范围，例如「近 20 期」。对比两个时段可以问「近 10 期和前 10 期有什么变化」。'
const verified = (row: Draw) => row.resultState === 'verified' && hasResult(row)

export function boundedRows(all: readonly Draw[], bounds: Bounds) {
  const first = all.findIndex(row => row.code === bounds.from)
  const last = all.findIndex(row => row.code === bounds.to)
  if (first < 0 || last < first) return
  return all.slice(first, last + 1)
}

// Count actual results, but preserve intervening gaps and unverified rows.
// Both local statistics and the API use this inclusive issue range.
export function recentVerifiedRows(all: readonly Draw[], count: number): readonly Draw[] | string {
  if (!Number.isInteger(count) || count <= 0) return hint
  let found = 0, end = 0
  for (let i = all.length - 1; i >= 0; i--) {
    if (!verified(all[i])) continue
    if (!found) end = i + 1
    found++
    if (found === count) {
      return end - i > 100 ? '单次分析最多使用本机已加载的 100 期。' : all.slice(i, end)
    }
  }
  return '本机已加载的历史中只有 ' + found + ' 期已核实开奖，无法取近 ' + count + ' 期。请缩小范围。'
}

export function liveQuestionRows(text: string, visible: readonly Draw[], all: readonly Draw[], reference?: Reference,
  avoidPrevious = false) {
  const problem = textProblem(text)
  if (problem) return problem
  // The draw to exclude is independent of the sample used for statistics.
  const line = avoidPrevious ? compact(text).replace(/(?:上[一1]?期|前[一1]期)/g, '') : compact(text)
  const spans = [...line.matchAll(spanPattern)]
  const withoutSpans = line.replace(spanPattern, '')
  const counts = [...withoutSpans.matchAll(livePeriodPattern)]
  const rest = withoutSpans.replace(livePeriodPattern, '')
  const issuePattern = /(?<!\d)第?(\d{7})期/g
  const issues = [...rest.matchAll(issuePattern)]
  if (counts.length + spans.length + issues.length > 1 ||
    /(?:第|近|过去|最新|最后|前|上)(?:的)?[+\d零一二三四五六七八九十百千两负.至到~–—-]+期/.test(rest.replace(issuePattern, '')) ||
    /[\d零一二三四五六七八九十百两]期?[至到~–—或和-][\d零一二三四五六七八九十百两]+期/.test(withoutSpans)) return hint
  let rows: readonly Draw[] | undefined = visible
  if (counts.length) {
    return recentVerifiedRows(all, periodCount(counts[0][1]))
  } else if (spans.length || issues.length) {
    rows = boundedRows(all, { from: spans[0]?.[1] ?? issues[0][1], to: spans[0]?.[2] ?? issues[0][1] })
    if (!rows) return '所查期号不在本机已加载的范围内，或起止期号顺序有误。'
  } else if (/最新一期|最新期|上期|最近一期/.test(line)) {
    rows = all.slice(-1)
  } else if (reference && !/(?:当前|图上|所选)(?:的)?(?:范围|走势|图表)/.test(line)) {
    rows = boundedRows(all, { from: reference.from_issue, to: reference.to_issue })
    if (!rows) return '本机已加载的历史不包含引用范围，请明确指定近几期。'
  }
  if (!rows.some(verified)) return '所选范围暂无已核实的开奖，请调整范围。'
  if (rows.length > 100) return '单次分析最多使用本机已加载的 100 期。'
  return rows
}

// Short follow-ups only use the most recent eligible reply. A signed
// selection and an explicit cancellation both take priority over inference.
export function continuesAnalysis(text: string) {
  const line = compact(text).replace(/^(那么?)?只看(?=近|最近|过去)/, '$1看')
  return /^(?:那么?|如果|再|还是|这次)?(?:(?:换成|改成|改用|换到)(?:最近|近|过去|最新|这)?|(?:看|用|按)?(?:最近|近|过去|最新|这))的?[-负.\d零一二三四五六七八九十百千两]+期(?:的)?(?:呢|看看|试试|怎么样|再分析一下|会怎样|又如何)?$/.test(line) ||
    /^(?:那|那么|再看|再看看|再说说|再讲讲|还有)?(?:红球?|蓝球?|奇偶|大小|三区|连号|重号|跨度|和值|冷热|遗漏)\d{0,2}(?:呢|怎么样|如何)$/.test(line) ||
    /^(?:能否|可以|请|帮我|再|继续|接着|能不能|详细|具体|深入|多|更|展开|进一步)*(?:解释|分析|说说|说|讲讲|讲|展开|解读|补充|举例)(?:一点|一下|点|些|吗|呢|原因|理由|看看|这个|刚才的回答)*$/.test(line) && /再|继续|接着|展开|进一步|详细|具体|深入/.test(line) ||
    /^(?:然后呢|还有呢|接着呢|为什么呢|为什么|怎么理解|能举个例子吗|那意味着什么)$/.test(line) ||
    /^(?:那么?|就|请)?(?:就)?(?:按(?:照)?(?:这个|刚才的|上面的|之前的)思路|基于以上|根据上面|结合刚才|在此基础上)/.test(line)
}

export function asksForInterpretation(text: string) {
  return /解读|解释|分析一下|深度分析|详细分析|深入分析|说说|讲讲|怎么看|如何看|有何特点|什么特点|有何规律|什么规律|说明什么|意味着什么|怎么理解|给点建议|帮我分析|请分析|分析(?:最近|近|过去|最新)|(?:AI|DeepSeek).*(?:分析|解读)/i.test(compact(text))
}

// A local card has no server-side conversation or signature. Recompute it
// here without forwarding its text, a saved ticket, or a stale AI reference.
export function continueLocal(text: string, last: TrendQuery, all: readonly Draw[],
  change = queryDelta(text)): TrendQuery | string | undefined {
  if (last.ticket || last.kind === 'overlap' || (!change && !continuesAnalysis(text))) return
  if (change) {
    const { count, color, number } = change
    const rows = count === undefined ? last.rows : recentVerifiedRows(all, count)
    if (typeof rows === 'string') return rows
    if (!color) return { ...last, rows }
    if (number !== undefined && (number < 1 || number > (color === 'red' ? 33 : 16))) {
      return color === 'red' ? '红球范围为 01–33。' : '蓝球范围为 01–16。'
    }
    return { kind: last.kind === 'omission' ? 'omission' : 'frequency', rows, color,
      ball: number ? { color, number } : undefined }
  }
  const line = compact(text)
  const count = [...line.matchAll(livePeriodPattern)][0]
  if (count) {
    const rows = recentVerifiedRows(all, periodCount(count[1]))
    return typeof rows === 'string' ? rows : { ...last, rows }
  }
  const metric = shapeMetric(line)
  if (metric) return { kind: 'shape', rows: last.rows, metric }
  if (/遗漏|冷热/.test(line)) {
    return { ...last, pair: undefined, kind: line.includes('遗漏') ? 'omission' : 'frequency' }
  }
  const ball = line.match(/([红蓝])球?(\d{1,2})?/)
  if (ball) {
    const color = ball[1] === '红' ? 'red' : 'blue'
    const number = Number(ball[2])
    if (ball[2] && (number < 1 || number > (color === 'red' ? 33 : 16))) {
      return color === 'red' ? '红球范围为 01–33。' : '蓝球范围为 01–16。'
    }
    return { kind: last.kind === 'omission' ? 'omission' : 'frequency', rows: last.rows, color,
      ball: number ? { color, number } : undefined }
  }
}

function distribution(values: number[]) {
  const n = values.length
  const sum = values.reduce((total, value) => total + value, 0)
  const mean = Math.floor((sum * 20 + n) / (2 * n)) / 10
  return { min: Math.min(...values), max: Math.max(...values), mean }
}

export function analysisFacts(rows: readonly Draw[]) {
  const stats = trendStats(rows)
  if (!stats?.summary || !stats.verified) return
  return {
    ...stats.summary, verified: stats.verified, skipped: stats.skipped, gaps: stats.gaps,
    sums: distribution(stats.draws.map(draw => draw.sum)),
    spans: distribution(stats.draws.map(draw => draw.reds[5] - draw.reds[0])),
  }
}
