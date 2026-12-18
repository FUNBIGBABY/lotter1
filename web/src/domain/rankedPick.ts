import { livePeriodPattern, textProblem } from './assistantQuestion'
import { countHits } from './chart'
import type { Draw } from './draw'
import { liveQuestionRows } from './liveAnalysis'
import type { Draft } from './picker'
import { rankedTicket } from './ticketFacts'
import type { Ticket } from './tickets'

export type RankedPick = {
  ticket: Ticket
  answer: string
  range: string
  statistics: { sample_size: number; red_counts: number[]; blue_counts: number[] }
}

// Only a complete, unambiguous order statistic can replace a model request.
// Keep broad requests like “偏热一点” and extra picking rules on their own path.
export function rankedPick(text: string, visible: readonly Draw[], all: readonly Draw[], draft: Draft,
  quoting: boolean): RankedPick | string | undefined {
  const line = text.normalize('NFKC').replace(/\s/g, '')
  if (!/[6六][颗个枚]?红/.test(line)) return
  const tieRule = /(?:同次数|同频|次数(?:一样|相同)|频次相同|并列|同样多)(?:时|则|就)?(?:优先)?(?:选择?|取|排|用|挑)?较?([大小])号/
  const cleaned = line.replace(/最近/g, '近').replace(livePeriodPattern, '').replace(/[,。!?;、]/g, '')
    .replace(/有?并列(?:时)?就?选号码([大小])的?$/, '并列取$1号')
    .replace(/的?频次选出最常出现的/, '出现次数最多的')
  const tie = cleaned.match(tieRule)?.[1] === '大' ? 'large' : 'small'
  const request = cleaned.replace(tieRule, '')
    .replace(/请|帮我|给我|为我|我想要?|根据|按照?|参考|开奖|(?:选|取|挑|来|生成|推荐|组成|凑出)(?:出)?|[一1]注|双色球|号码|吧|可以吗/g, '')
  const extreme = request.match(/^(?:开出|出现)?(?:次数|频次|频率)?(最多|最少|最高|最低|最热|最冷)的?前?/)
  if (!extreme || /^(最多|最少)/.test(request)) return
  if (!/^[6六][颗个枚]?红球?(?:和|与|加|另加|及|配|搭配|以及|\+)?[1一][颗个枚]?蓝球?$/.test(request.slice(extreme[0].length))) return
  const direction = /最少|最低|最冷/.test(extreme[1]) ? 'cold' : 'hot'
  const problem = textProblem(text.trim())
  if (problem) return problem
  if (quoting) return '按频次取号只用本机数据，请先取消引用。'
  const rows = liveQuestionRows(text, visible, all)
  if (typeof rows === 'string') return rows
  const { verified, counts } = countHits(rows.filter(r => r.resultState === 'verified'))
  const statistics = { sample_size: verified, red_counts: counts.slice(0, 33), blue_counts: counts.slice(33) }
  const ticket = rankedTicket(statistics, direction, tie)
  const { locked, excluded } = draft
  if (locked.reds.some(n => !ticket.reds.includes(n)) || (locked.blue !== null && locked.blue !== ticket.blue) ||
    ticket.reds.some(n => excluded.reds.includes(n)) || excluded.blues.includes(ticket.blue)) {
    return '按频次取出的号码与图上锁定或排除条件冲突，请调整条件。'
  }
  const order = direction === 'hot' ? '多到少' : '少到多'
  const answer = '按 ' + verified + ' 期已核实开奖，红蓝球分别按次数从' + order +
    '排序，同次数优先取' + (tie === 'large' ? '大' : '小') + '号。取前六红和第一蓝，红球按号码升序显示。'
  return { ticket, answer, statistics, range: rows[0].code + ' – ' + rows[rows.length - 1].code }
}
