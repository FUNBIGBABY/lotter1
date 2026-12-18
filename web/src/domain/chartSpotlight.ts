import type { Turn } from '../features/AssistantChat'
import { isBallEdit } from './assistantFollow'
import { periodCount, textProblem } from './assistantQuestion'
import { countHits, type Color, type Selection } from './chart'
import { hasResult, type Draw } from './draw'
import { historyContext } from './historyContext'
import { boundedRows } from './liveAnalysis'
import { toTicket, type Ticket } from './tickets'
import type { TrendQuery } from './trendQuery'

export type ChartSpotlight = {
  color: Color; number: number; from: string; to: string; codes: string[]; hits: number; label: string
}
export type SpotlightQuery = {
  color?: Color; number?: number; position?: number; explain?: boolean; notice?: string
}

const specify = '请指定一颗球，例如「在图上标出红球 30」或「高亮第二注蓝球」。'
const wrongRange = '请核对球号，红球范围为 01–33，蓝球范围为 01–16。'
const unavailable = '找不到对应的选号或统计，请先选择一条有号码或走势的回复。'
const mismatch = '原回复的样本和当前开奖无法核对，请重新查询。'

// Free lookups keep the original draw objects, not a signed API turn. Never
// fall through to an older ticket when the latest answer is a local lookup.
export function localSpotlight(query: SpotlightQuery, source: TrendQuery, all: readonly Draw[]): ChartSpotlight | string {
  if (query.notice) return query.notice
  const { rows, ball, kind } = source
  if (!['overview', 'frequency', 'omission'].includes(kind) || query.position != null) return specify
  const color = query.color ?? ball?.color ?? source.color
  const number = query.number ?? ball?.number
  if (!color || number == null) return specify
  if (source.pair && source.pair[color] !== number) return '这颗球与原查询不同，请重新查询。'
  if ((source.color && source.color !== color) || (ball && (color !== ball.color || number !== ball.number))) {
    return '这颗球与原查询不同，请重新查询。'
  }
  if (!Number.isInteger(number) || number < 1 || number > (color === 'blue' ? 16 : 33)) return wrongRange
  if (!rows.length || rows.length > 100) return mismatch
  const from = rows[0].code, to = rows.at(-1)!.code
  const current = boundedRows(all, { from, to })
  if (current?.length !== rows.length || rows.some((row, i) => current[i] !== row)) return mismatch
  const verified = rows.filter(row => row.resultState === 'verified' && hasResult(row))
  if (!verified.length) return mismatch
  const hits = verified.filter(row => color === 'red' ? row.reds.includes(number) : row.blue === number).length
  return { color, number, from, to, codes: verified.map(row => row.code), hits, label: '本机统计 · 原查询范围' }
}

// Only explicit, read-only gestures belong here. In particular, placing a
// ticket on the chart and altering the draft keep their own confirmation flow.
export function parseSpotlight(text: string): SpotlightQuery | undefined {
  const line = text.normalize('NFKC').replace(/(\d)\s+(?=\d)/g, '$1、').replace(/\s/g, '')
  if (!/高亮|标一下|标出|标记|标注|突出显示|圈出|圈一下/.test(line) &&
      !/(?:走势图|图上|图表|图里|图中)(?:给我)?(?:查看|看看|显示|定位|找找|看一下)/.test(line)) return
  if (/放到|放在|填入|上图|试选|补齐|生成|另选|重选|再来|换|改[为成掉号]|排除|撤销|保存/.test(line) ||
      /(?:来|选|配|帮我|给我|推荐|挑)[一二三四五两\d]+[注组]/.test(line) || isBallEdit(line)) return
  const problem = textProblem(text)
  if (problem) return { notice: problem }
  if (/不要|不用|别|不想|取消|清除|关闭|移除/.test(line)) return { notice: '如需退出，请在走势图点「清除高亮」。' }
  if (/期|第[^注]*[组版]|前一?段|后一?段|基准/.test(line)) {
    return { notice: '高亮只沿用原回复的一段样本，请先选择对应答复。' }
  }

  const ordinal = /第([\d一二三四五六七八九十零两]+)注/g
  const positions = [...line.matchAll(ordinal)]
  const rest = line.replace(ordinal, ',').replace(/一下|这[一1]注|上[一1]注/g, '')
  const balls = rest.match(/[\d一二三四五六七八九十零两]+/g) ?? []
  const red = rest.includes('红'), blue = rest.includes('蓝')
  if (positions.length > 1 || /第|[+负.-]\d|[\d一二三四五六七八九十两][注组位颗个次枚]/.test(rest) ||
      balls.length > 1 || (red && blue)) {
    return { notice: specify }
  }
  const result: SpotlightQuery = {}
  if (positions.length) result.position = periodCount(positions[0][1])
  if (red || blue) result.color = red ? 'red' : 'blue'
  if (balls[0]) result.number = periodCount(balls[0])
  if (/为什么|为何|为啥|解释|原因|依据|理由|怎么选/.test(line)) result.explain = true
  return result
}

function candidate(query: SpotlightQuery, tickets: Ticket[]) {
  const { position, color, number } = query
  if (position != null && (!Number.isInteger(position) || !tickets[position - 1])) return '请核对原回复的注序。'
  if (number == null && color !== 'blue') return specify
  const matches = tickets.flatMap((ticket, i) => {
    if (position != null && i + 1 !== position) return []
    const available: Color[] = []
    if (color !== 'blue' && number != null && ticket.reds.includes(number)) available.push('red')
    if (color !== 'red' && (number == null || ticket.blue === number)) available.push('blue')
    return available.map(color => ({ position: i + 1, color, number: number ?? ticket.blue }))
  })
  if (!matches.length) return '这注没有这颗球，请核对原回复的号码和球色。'
  if (matches.some(ball => ball.position !== matches[0].position)) return '有多注符合，请写明第几注。'
  if (matches.length > 1) return '这注红蓝同号，请明确写出红球或蓝球。'
  return matches[0]
}

function reason(turn: Turn, ball: { color: Color; number: number; position: number }, explain?: boolean) {
  const { color, number, position } = ball
  const { action, draft } = turn.instruction
  const contains = (s: Selection) => color === 'red' ? s.reds.includes(number) : s.blue === number
  if (turn.localRank) return '本机按同色球开出次数排序取号'
  if (contains(draft.locked)) return '原选号条件锁定了这颗球'
  if (action === 'complete' && contains(draft.pick)) return '原选号条件要求保留这颗球'
  if (turn.solveResult?.spec.rules.some(rule => !rule.soft && (!rule.target || rule.target === position) &&
      rule.kind === 'keep_' + color && rule.values.includes(number))) return '原方案指定保留这颗球'
  return explain ? '只能核对历史次数，无法确认选中原因' : '原回复的已核实样本'
}

// Recount both colours against the frozen window, never the visible chart,
// draft, raw model prose or a range inferred from the candidate's issue.
export function makeSpotlight(query: SpotlightQuery, source: Turn | undefined, all: readonly Draw[],
  issue: string, generation: number): ChartSpotlight | string {
  if (query.notice) return query.notice
  if (!source || source.memory) return unavailable
  const { archived, historySnapshot, reference, bounds, statistics, historyResult } = source
  const original = source.toolResult?.task === 'explain_ticket' ? source.instruction.follow?.reference : undefined
  if ([archived, historySnapshot, reference, original].some(s => s && (s.issue !== issue || s.generation !== generation))) {
    return '原期次或开奖版本已变化，请重新选号或查询。'
  }
  const range = /^(\d+) – (\d+)$/.exec(source.range)
  if (!range || !statistics) return mismatch
  const [, from, to] = range
  if (bounds && (bounds.from !== from || bounds.to !== to)) return mismatch
  if (reference && (reference.from_issue !== from || reference.to_issue !== to)) return mismatch
  const rows = boundedRows(all, { from, to })
  if (!rows || rows.length > 100 || new Set(rows.map(r => r.code)).size !== rows.length) return mismatch
  const verified = rows.filter(r => r.resultState === 'verified' && hasResult(r))
  const { counts } = countHits(verified)
  if (!verified.length || verified.length !== statistics.sample_size || statistics.red_counts.length !== 33 ||
      statistics.blue_counts.length !== 16 ||
      [...statistics.red_counts, ...statistics.blue_counts].some((n, i) => n !== counts[i])) return mismatch

  const tickets = source.tickets ?? (source.ticket ? [source.ticket] : original?.candidate ? [original.candidate] : [])
  let { color, number } = query
  let label = '原回复的已核实样本'
  if (number != null && (!Number.isInteger(number) || number < 1 || number > (color === 'blue' ? 16 : 33))) {
    return wrongRange
  }
  if (tickets.length) {
    if (tickets.some(ticket => !toTicket(ticket))) return unavailable
    const ball = candidate(query, tickets)
    if (typeof ball === 'string') return ball
    color = ball.color
    number = ball.number
    label = (tickets.length > 1 ? '第 ' + ball.position + ' 注 · ' : '') + reason(source, ball, query.explain)
  } else {
    if (query.position != null || (!historyResult && source.instruction.action !== 'analyze')) return unavailable
    if (historyResult) {
      if (historyResult.baseline) return '请先单独查询要高亮的时段。'
      const history = historyContext(source, { issue, generation }, all)
      if (!history || history.rows[0].code !== from || history.rows.at(-1)?.code !== to) return mismatch
      const checked = history.query
      if (checked.color !== 'both') color ??= checked.color
      number ??= checked.number ?? undefined
      if ((checked.color !== 'both' && color !== checked.color) || (checked.number && number !== checked.number)) {
        return '这颗球与原查询不同，请重新查询。'
      }
    }
    if (!color || number == null) return specify
    if (color === 'blue' && number > 16) return wrongRange
    label = '本次只查看历史统计'
  }
  return { color, number, from, to, codes: verified.map(row => row.code), hits: statistics[`${color}_counts`][number - 1], label }
}
