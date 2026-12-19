import type { queryDelta } from './assistantRequest'
import { periodCount, textProblem } from './assistantQuestion'
import type { Draw } from './draw'
import { trendStats, type Summary } from './trendStats'

type Color = 'red' | 'blue'
type Focus = { color?: Color; number?: number; shape: boolean }
type Window = {
  label: string
  size: number
  first: string
  last: string
  verified: number
  skipped: number
  gaps: number
  summary: Summary & { averageSpan: number }
}

export type RateChange = { number: number; recent: number; baseline: number; points: number }

export type PeriodComparison = Focus & {
  recent: Window
  baseline: Window
  adjacent: boolean
  boundaryGap: boolean
  red: RateChange[]
  blue: RateChange[]
}

const boundsHint = '请明确两个范围，例如「近 10 期和前 10 期」或「近 10 期和近 30 期」。'
const colorHint = '请一次比较一个指定号码，注明球色，例如「红球 08」。'
const period = /(?:最近|最新|最后|过去|过往|近|这|之前|此前|前面?|上)的?([+负.\d零一二三四五六七八九十百千两-]+)期/g
const shape = /和值|跨度|奇偶|单双|大小|三区|分区|连号|重号|分布/
const continuation = /^(?:那(?:么)?|再|改成|换成|看看|再看|看)?(?:[红蓝]球?\d*|和值|跨度|奇偶比?|单双比?|大小比?|三区|连号|重号|分布)(?:呢|如何|怎么样|有什么变化)?[?。!]*$/
const resize = /^(?:那(?:么)?|再看|看看|改成|改为|换成|换到|换为|用)(?:呢|的呢|如何|怎么样)?[?。!]*$/

export function comparisonFocus(rest: string): Focus | string {
  const ball = rest.match(/([红蓝])球?(\d+)/)
  if (/\d/.test(rest.replace(ball?.[0] ?? '', ''))) return colorHint
  const red = rest.includes('红'), blue = rest.includes('蓝')
  if (ball && red && blue) return colorHint
  const color = red === blue ? undefined : red ? 'red' : 'blue'
  const number = ball ? Number(ball[2]) : undefined
  if (ball && ball[2].length > 2) return red ? '红球范围为 01–33。' : '蓝球范围为 01–16。'
  return checkedFocus({ color, number, shape: shape.test(rest) })
}

function checkedFocus(target: Focus): Focus | string {
  const { color, number } = target
  if (number !== undefined && (number < 1 || number > (color === 'red' ? 33 : 16))) {
    return color === 'red' ? '红球范围为 01–33。' : '蓝球范围为 01–16。'
  }
  return target
}

function sample(rows: readonly Draw[], label: string) {
  const stats = trendStats(rows)
  if (!stats) return '期次顺序或范围无效，请核对开奖历史。'
  if (!stats.summary) return label + '没有已核实的有效开奖，无法比较，请调整范围。'
  const averageSpan = stats.draws.reduce((total, d) => total + d.reds[5] - d.reds[0], 0) / stats.verified
  const window: Window = {
    label, size: rows.length, first: rows[0].code, last: rows.at(-1)!.code,
    verified: stats.verified, skipped: stats.skipped, gaps: stats.gaps,
    summary: { ...stats.summary, averageSpan },
  }
  return { window, red: stats.reds, blue: stats.blues }
}

export function comparisonInput(text: string) {
  const line = text.normalize('NFKC').replace(/\s/g, '').replaceAll('3区', '三区')
    // A shared "近" in "近 10 期和 30 期" still names two rolling windows.
    .replace(/((?:近|过去|过往|最新|最后)的?[\d零一二三四五六七八九十百两]+期(?:和|与|跟|及|、))(?=[\d零一二三四五六七八九十百两]+期)/, '$1近')
  const ranges = [...line.matchAll(period)]
  const rest = line.replace(period, '')
  return { line, ranges, rest }
}

type PriorWindows = { adjacent: boolean; recent: { size: number }; baseline: { size: number } }

// The local comparison and its optional AI interpretation share exactly the
// same draw positions. Pending results take a place but never count as a hit.
export function comparisonRows({ ranges, rest }: ReturnType<typeof comparisonInput>, all: readonly Draw[], previous?: PriorWindows,
  resized?: number) {
  if (ranges.length > 2 || /第?\d+期/.test(rest) || (!previous && ranges.length !== 2)) return boundsHint
  const sizes = ranges.map(m => periodCount(m[1]))
  const earlier = ranges.map(m => /^(?:上|前|之前|此前)/.test(m[0]))
  if (sizes.some(n => !Number.isSafeInteger(n) || n < 1) || (ranges.length && earlier.every(Boolean))) return boundsHint
  let adjacent: boolean, near: number, base: number
  if (previous && ranges.length < 2) {
    adjacent = previous.adjacent
    near = resized ?? sizes[0] ?? previous.recent.size
    if (!Number.isSafeInteger(near) || near < 1) return boundsHint
    base = adjacent && previous.recent.size === previous.baseline.size ? near : previous.baseline.size
  } else {
    adjacent = earlier.includes(true)
    near = adjacent ? sizes[earlier.indexOf(false)] : Math.min(...sizes)
    base = adjacent ? sizes[earlier.indexOf(true)] : Math.max(...sizes)
  }
  if (!adjacent && near >= base) return '嵌套对比需要两个不同的期数，近期范围应小于基准范围。'
  const needed = adjacent ? near + base : base
  const available = Math.min(all.length, 100)
  if (needed > available) return '本次对比需要 ' + needed + ' 期，本机仅可查 ' + available + ' 期，请缩小范围。'
  const latest = all.slice(-near)
  const earlierRows = adjacent ? all.slice(-needed, -near) : all.slice(-base)
  if (adjacent && (earlierRows.at(-1)!.date >= latest[0].date ||
    new Set(all.slice(-needed).map(row => row.code)).size !== needed)) {
    return '两段期次顺序无效，请核对开奖历史。'
  }
  return { latest, earlierRows, adjacent }
}

export function periodComparison(text: string, all: readonly Draw[], previous?: PeriodComparison,
  delta?: ReturnType<typeof queryDelta>):
PeriodComparison | string | undefined {
  const input = comparisonInput(text)
  const { line, ranges, rest } = input
  const changeColor = previous && (delta?.color || !ranges.length && continuation.test(line))
  const changeSize = previous && !changeColor && (delta?.count !== undefined || ranges.length === 1 && resize.test(rest))
  if (ranges.length < 2 && !changeColor && !changeSize) return
  const problem = textProblem(text)
  if (problem) return problem
  if (/选号|生成|预测|推荐|补齐|选一|来一|一注|一组|策略|排除|保留|解读|解释|为什么|DeepSeek/i.test(rest)) {
    return '本机可以比较两个范围。请为选号或 AI 解读指定一个范围，例如「根据近 20 期选一注」。'
  }
  if (/遗漏|未开|未出|没出|查重|重合|逐期/.test(rest)) return '这项查询请一次指定一个范围。'
  const windows = comparisonRows(input, all, previous, delta?.count)
  if (typeof windows === 'string') return windows
  const target = changeSize ? previous : delta?.color
    ? checkedFocus({ color: delta.color, number: delta.number, shape: false }) : comparisonFocus(rest)
  if (typeof target === 'string') return target
  const { latest, earlierRows, adjacent } = windows
  const recent = sample(latest, '近 ' + latest.length + ' 期')
  if (typeof recent === 'string') return recent
  const baseline = sample(earlierRows, (adjacent ? '前 ' : '近 ') + earlierRows.length + ' 期')
  if (typeof baseline === 'string') return baseline
  const a = recent.window.verified, b = baseline.window.verified
  const changes = (color: Color): RateChange[] => {
    return recent[color].map(({ number, count }, i) => {
      const old = baseline[color][i].count
      // Subtract cross products before division so mathematically tied deltas stay tied.
      return { number, recent: count, baseline: old, points: 100 * (count * b - old * a) / (a * b) }
    }).sort((x, y) => y.points - x.points || x.number - y.number)
  }
  return {
    color: target.color, number: target.number, shape: target.shape,
    recent: recent.window, baseline: baseline.window, adjacent,
    boundaryGap: adjacent && (!!latest[0].gapBefore || latest[0].previousCode !== baseline.window.last),
    red: changes('red'), blue: changes('blue'),
  }
}
