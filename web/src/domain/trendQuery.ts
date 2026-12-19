import { livePeriodPattern, periodCount, textProblem } from './assistantQuestion'
import type { Draw } from './draw'
import { parseSample, toTicket, type Ticket } from './tickets'

type Color = 'red' | 'blue'
export type TrendQuery = {
  kind: 'overview' | 'frequency' | 'omission' | 'shape' | 'draws' | 'overlap'
  rows: readonly Draw[]
  color?: Color
  ball?: { color: Color; number: number }
  pair?: { red: number; blue: number }
  metric?: 'sum' | 'span' | 'odd' | 'size' | 'zone' | 'consecutive' | 'repeat'
  ticket?: Ticket
  source?: string
}

type Context = {
  history: readonly Draw[]
  all: readonly Draw[]
  current: Ticket | null
  previous?: Ticket | null
  selected?: Ticket | null
  saved: readonly Ticket[]
  recentRows?: (all: readonly Draw[], count: number) => readonly Draw[] | string
}

const metrics = [
  ['sum', /和值|总和|和数/],
  ['span', /跨度/],
  ['odd', /奇偶|单双|奇数|偶数/],
  ['size', /大小|大号|小号/],
  ['zone', /三区|3区|分区|区间分布/],
  ['consecutive', /连号|连码|相邻号/],
  ['repeat', /重号|重码|重复号/],
] as const

export function shapeMetric(text: string) {
  return metrics.find(([, pattern]) => pattern.test(text))?.[0]
}

const boundsHint = '请指定一个有效范围，例如「近 10 期」或「2026132 至 2026141 期」。'

// Extract scope, subjects and metric separately. Changing the order of
// those facts does not change the projection. Other tasks keep their route.
export function pairedFrequency(text: string, history: readonly Draw[], all: readonly Draw[],
  recentRows: NonNullable<Context['recentRows']>): TrendQuery | string | undefined {
  const line = text.normalize('NFKC').replace(/(\d)\s+(?=\d)/g, '$1、').replace(/\s/g, '')
  const subjects = [...line.matchAll(/([红蓝])球?(\d+)(?![\d期注])/g)]
  if (subjects.length !== 2 || subjects[0][1] === subjects[1][1]) return
  const metric = /频次|次数|几次|多少次|几回|多少回/
  if (!metric.test(line) || /遗漏|跨度|和值|奇偶|逐期|选号|生成|推荐|挑|配|给我一注|换|改号|对比两段|deepseek|AI/i.test(line)) return
  const problem = textProblem(text)
  if (problem) return problem
  const window = range(line, { history, all, saved: [], current: null, recentRows })
  if (typeof window === 'string') return window
  let rest = window.rest
  for (const [subject] of subjects) rest = rest.replace(subject, '')
  if (/\d|第|之前|上一?期|前一期|[红蓝]球|[注组]|概率|预测|保留|排除|选[一二两三四五]|查重/.test(rest)) return
  const [r, b] = subjects[0][1] === '红' ? subjects : subjects.slice().reverse()
  const red = Number(r[2]), blue = Number(b[2])
  if (r[2].length > 2 || b[2].length > 2 || red < 1 || red > 33 || blue < 1 || blue > 16) {
    return '红球范围为 01–33，蓝球范围为 01–16。'
  }
  return { kind: 'frequency', rows: window.rows, pair: { red, blue } }
}
const ticketHint = '请提供一注完整号码，例如「01 02 03 04 05 06 + 07」，红球不能重复。'
// Include invalid values so e.g. "近 -1 期" produces an error, not a default window.
const periodWindow = /(?:近|过去|过往|最新|最后|这|前|上)的?\s*([-负.\d零一二三四五六七八九十百千两]+)\s*期/g

// Resolve bounds using the actual issue order, including cross-year windows.
// Keep pending/review rows: filtering them could hide a break in the omission count.
function range(text: string, ctx: Context) {
  const windows = [...text.matchAll(ctx.recentRows ? livePeriodPattern : periodWindow)]
  const spans = [...text.matchAll(/第?\s*(\d{3,})\s*期?\s*(?:到|至|[-~—–])\s*第?\s*(\d{3,})\s*期?/g)]
  let rest = text
  for (const match of [...windows, ...spans]) rest = rest.replace(match[0], ' ')
  const issues = [...rest.matchAll(/第\s*(\d+)\s*期|(\d{3,})\s*期|(\d{5,})/g)]
  if (windows.length + spans.length + issues.length > 1) return boundsHint

  if (windows.length) {
    const count = periodCount(windows[0][1])
    if (!Number.isInteger(count) || count < 1) return boundsHint
    if (ctx.recentRows) {
      const rows = ctx.recentRows(ctx.all, count)
      return typeof rows === 'string' ? rows : { rest, rows, single: count === 1 }
    }
    const available = Math.min(100, ctx.all.length)
    if (count > available) return '本机最多可查 ' + available + ' 期，请缩小查询范围。'
    return { rest, rows: ctx.all.slice(-count), single: count === 1 }
  }
  if (issues.length || spans.length) {
    const single = issues[0]?.slice(1).find(Boolean)
    const start = single ?? spans[0][1], end = single ?? spans[0][2]
    if (single) rest = rest.replace(issues[0][0], ' ')
    const first = ctx.all.findIndex(row => row.code === start)
    const last = ctx.all.findIndex(row => row.code === end)
    if (first < 0 || last < 0) return '所查期号不在本机已加载的开奖历史中，请核对期号。'
    if (last < first) return '起始期不能晚于结束期。'
    return { rest, rows: ctx.all.slice(first, last + 1), single: first === last }
  }
  if (/(?:最新|最近|最后一)期/.test(text)) return { rest, rows: ctx.all.slice(-1), single: true }
  if (/第[\d零一二三四五六七八九十百两]+期/.test(text)) return boundsHint
  return { rest, rows: ctx.history, single: false }
}

function compare(rest: string, rows: readonly Draw[], ctx: Context): TrendQuery | string {
  const line = rest.replace(/\s/g, '')
  const index = line.match(/第([\d一二三四五六七八九十百两零]+)注/)
  let ticket: Ticket | null | undefined, source: string
  if (index) {
    if (/[\d+]|第.+注/.test(line.replace(index[0], ''))) return '请一次指定本期号码单中的一注。'
    const n = periodCount(index[1])
    ticket = ctx.saved[n - 1]
    if (!ticket) return '找不到这注已存号码，请核对本期号码单。'
    source = '已存第 ' + n + ' 注'
  } else if (/已存|保存|号码单|第.+注/.test(line)) {
    return '请指定本期号码单中的第几注。'
  } else if (/[\d+]/.test(line)) {
    if (/[-.]\d/.test(line)) return ticketHint
    // Keep separators in the original text so space-delimited balls stay distinct.
    const raw = rest.replace(/[\s,、+]*蓝球?\s*[:：]?\s*/, '+').match(/[\d+][\s\S]*[\d+]/)?.[0]
    ticket = raw ? parseSample(raw) : null
    source = '手动输入'
  } else if (/当前的?号码|手选|试选|草稿|图上/.test(line)) {
    ticket = ctx.current
    source = '当前试选'
  } else {
    ticket = ctx.selected ?? ctx.previous ?? (/上一?[注组]|刚才|刚刚/.test(line) ? null : ctx.current)
    source = ctx.selected ? '所选候选' : ctx.previous ? '上一注' : '当前试选'
    if (!ticket) return '当前没有可核对的候选，请先生成一注、完成试选或输入一注号码。'
  }
  const valid = ticket && toTicket(ticket)
  return valid ? { kind: 'overlap', rows, ticket: valid, source } : ticketHint
}

// Return undefined only for other commands/questions. A malformed local
// lookup must never fall through to a paid model call.
export function trendQuery(text: string, ctx: Context): TrendQuery | string | undefined {
  const original = text.normalize('NFKC').trim()
  const line = original.replace(/\s/g, '')
  // An explicit opt-out in its own clause is not a request for new numbers.
  // Only ignore it for action detection. Range and privacy checks use the original.
  const action = line.replace(/(?:试|候|已|所)选/g, '')
    .replace(/(?:^|[,。!?;])(?:然后)?(?:不用|不要|无需|别)(?:再)?(?:给我|帮我)?(?:选号|推荐号码|生成号码)(?=$|[,。!?;])/g, '')
  if (!line || /生成(?!的)|推荐(?!的)|补齐|换|改成|改为|选号|(?:选|来|给我)[一两二三\d]+[注组]|怎么选|记住|忘记|偏好|生日/.test(action) ||
    /为什么|为何|如何理解|怎么理解|什么意思|是什么意|什么是|怎么算|预测|概率|一定会|下(?:一)?期|会再开/.test(line)) return
  // Multiple spaced numbers also occur in keep/exclude commands. A reference
  // to a ticket can be a follow-up about its individual balls, not a match.
  const command = /保留|带上|喜欢|排除|不要|避开|这次|本次|以后|今后|删除|移除|忘掉/.test(line)
  const handwritten = !command && /\+|(?:\d{1,2}[\s,、]+){3}/.test(original)
  const subject = /(?:这|上|那|该)一?[注组]|第.+注|试选|手选|草稿|已存|已保存|号码单|刚才|刚刚|候选/.test(line)
  const overlap = handwritten || /重合|查重|历史比对|历史核对|一模一样|完全相同|对比历史/.test(line) ||
    (subject && /历史|出现过|开出过|开过|出过|相同|重复|匹配|一样|中几|是否出现|有没有出现|出现了?吗|期[中里内]?出现了?[几多]|重号/.test(line))
  if (subject && !overlap) return
  const omission = /遗漏|未开|没(?:有)?[开出]|未出|多久没|上次开/.test(line.replaceAll('有没有', '是否'))
  const frequency = /冷热|热冷|[冷热][门球号]|最[冷热]|频次|频率|出现|几次|多少次|开出次数|开得最|开过|出过/.test(line)
  const shape = metrics.filter(([, match]) => match.test(line))
  const draws = /开奖号码|开奖结果|开奖明细|历史开奖|开奖历史|开奖列表|查历史|逐期|每期|明细|详情|开了什么|开出什么|开奖情况|开奖[。!?]*$/.test(line)
  const explicit = /\d{5,}/.test(original) || /第\d+期/.test(line) ||
    original.search(ctx.recentRows ? livePeriodPattern : periodWindow) >= 0
  if (!overlap && !frequency && !omission && !shape.length && !draws && !explicit &&
      !/走势统计|高级统计|历史统计|高级走势|最新期/.test(line)) return
  if (/^(?:请|帮我|请帮我)?(?:分析|看看|统计)(?:当前|最近|这|这一|最近这一|所选)?(?:开出次数|次数|历史|开奖|走势)?[。!?]*$/.test(line)) return
  const problem = textProblem(original)
  if (problem) return problem
  const window = range(original, ctx)
  if (typeof window === 'string') return window
  const { rows, rest, single } = window
  if (!rows.length || rows.length > 100) return '请选择 1 至 100 期已加载的开奖历史。'
  const compact = rest.replace(/\s/g, '')
  if (overlap) return compare(rest, rows, ctx)
  if (shape.length) return { kind: 'shape', rows, metric: shape.length === 1 ? shape[0][0] : undefined }
  if (omission || frequency || /[红蓝]球?\d/.test(compact)) {
    const matches = [...compact.matchAll(/([红蓝])球?\s*(\d+)/g)]
    const color = /红/.test(compact) === /蓝/.test(compact) ? undefined : /红/.test(compact) ? 'red' : 'blue'
    if (matches.length > 1 || /[红蓝]球?\s*\d+[\s,、和]+\d+/.test(rest)) return '请一次查询一个号码，或直接查询全部冷热和遗漏。'
    const kind = omission ? 'omission' : 'frequency'
    if (matches.length) {
      if (!color) return '请注明一个号码的球色，例如「红球 02」。'
      const number = Number(matches[0][2])
      if (matches[0][2].length > 2 || /\d\.\d/.test(compact) || number < 1 || number > (color === 'red' ? 33 : 16)) {
        return color === 'red' ? '红球范围为 01–33。' : '蓝球范围为 01–16。'
      }
      return { kind, rows, color, ball: { color, number } }
    }
    if (/\d/.test(compact)) return '请注明球色和号码，例如「红球 02」或「蓝球 07」。'
    return { kind, rows, color }
  }
  return { kind: draws || single ? 'draws' : 'overview', rows }
}
