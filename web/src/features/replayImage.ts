import { digits } from '../domain/chart'
import { hasResult, type Draw } from '../domain/draw'
import { validDate } from '../domain/exportSheet'
import { checkSheet, toTicket, type Hits, type Ticket } from '../domain/tickets'
import { ball, landscape, renderPng, rounded, text } from './sheetImage'

export type ReplayImageInput = {
  target: Draw
  ticket: Ticket | null
  result: Draw | null
  source: 'snapshot' | 'sample'
}

// Only the explicit reveal can supply an answer. Neither target metadata nor
// the current sheet is a source of numbers, even when the issue codes match.
export function replayImage({ target, ticket, result, source }: ReplayImageInput) {
  const { code, date } = target
  if (typeof code !== 'string' || !/^\d+$/.test(code) || !validDate(date) ||
    (source !== 'snapshot' && (import.meta.env.MODE === 'guest' || source !== 'sample'))) throw new Error('回放期次无效，请重新读取。')
  const trial = ticket && toTicket(ticket)
  if (ticket && !trial) throw new Error('回放试选号码无效，请重新选择。')
  if (result && (result.code !== code || result.date !== date ||
    result.resultState !== 'verified' || !hasResult(result))) throw new Error('回放结果与目标期不符，请重新读取。')
  const answer = result && toTicket(result)
  if (!trial && !answer) throw new Error('请先试选完整一注或揭晓结果。')
  const hits = trial && result ? checkSheet({ code, picks: [trial] }, result)![0] : null
  const filename = '拾彩-历史回放-' + code + (answer ? '-已揭晓' : '-试选') +
    (import.meta.env.MODE !== 'guest' && source === 'sample' ? '-演示' : '') + '.png'
  return { code, date, trial, answer, hits, source, filename }
}

type Page = ReturnType<typeof replayImage>
type Context = CanvasRenderingContext2D
const score = (hits: Hits) => '命中 ' + hits.reds.length + ' 红 ' + Number(hits.blue) + ' 蓝'
const numbers = ({ reds, blue }: Ticket) => '红球 ' + reds.map(digits).join(' ') + '，蓝球 ' + digits(blue)

export function replayDescription(page: Page) {
  const parts = ['拾彩 · 历史回放', '双色球第 ' + page.code + ' 期', page.date]
  if (import.meta.env.MODE !== 'guest' && page.source === 'sample') parts.push('演示数据')
  if (page.answer) parts.push('开奖号码 ' + numbers(page.answer))
  if (page.trial) parts.push('我的试选 ' + numbers(page.trial))
  if (page.hits) parts.push(score(page.hits))
  return parts.join('，')
}

function row(ctx: Context, top: number, label: string, pick: Ticket, hits: Hits | null) {
  text(ctx, label, 78, top + 50, 38, 700, '#45281d')
  if (hits) {
    text(ctx, '实心球表示命中', 283, top + 52, 29, 500, '#81665b')
    rounded(ctx, 710, top + 19, 296, 62, 31, '#fff0e6')
    text(ctx, score(hits), 858, top + 52, 34, 700, '#b53616', 'center')
  }
  const y = top + 146
  const drawBall = (x: number, n: number, blue: boolean) => {
    if (!hits || (blue ? hits.blue : hits.reds.includes(n))) return ball(ctx, x, y, n, blue)
    ctx.beginPath()
    ctx.arc(x, y, 47, 0, 2 * Math.PI)
    ctx.lineWidth = 4
    ctx.strokeStyle = blue ? '#bad1f5' : '#f1c9c0'
    ctx.stroke()
    text(ctx, digits(n), x, y + 3, 49, 500, '#817670', 'center')
  }
  pick.reds.forEach((n, i) => drawBall(129 + i * 130, n, false))
  rounded(ctx, 850, y - 3, 34, 6, 3, '#bfaaa0')
  rounded(ctx, 864, y - 17, 6, 34, 3, '#bfaaa0')
  drawBall(955, pick.blue, true)
}

export function renderReplay(page: Page) {
  const double = !!(page.answer && page.trial)
  const bottom = 298 + (double ? 460 : 230)
  return renderPng(bottom + 113, (ctx, logo) => {
    ctx.fillStyle = '#fff0e0'
    ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height)
    landscape(ctx)
    if (logo) ctx.drawImage(logo, 66, 48, 62, 62)
    text(ctx, '拾彩', logo ? 140 : 66, 82, 50, 700, '#39241b')
    rounded(ctx, 275, 37, 278, 85, 22, '#bd3e1c')
    text(ctx, '历史回放', 414, 82, 53, 700, '#ffffff', 'center')
    text(ctx, '第 ' + page.code + ' 期', 66, 177, 69, 700, '#34231c', 'left', 600)
    text(ctx, '开奖日期 ' + page.date, 70, 245, 32, 500, '#705244')
    if (import.meta.env.MODE !== 'guest' && page.source === 'sample') {
      rounded(ctx, 410, 218, 174, 52, 26, '#ffdebc')
      text(ctx, '演示数据', 497, 245, 30, 700, '#a73f1b', 'center')
    }
    rounded(ctx, 32, 298, 1016, bottom - 298, 34, '#fffefd')
    if (page.answer) row(ctx, 298, '开奖号码', page.answer, null)
    if (double) {
      ctx.fillStyle = '#f1e9e0'
      ctx.fillRect(72, 527, 936, 2)
    }
    if (page.trial) row(ctx, bottom - 230, '我的试选', page.trial, page.hits)
    text(ctx, '仅供复盘，未计入正式号码单', 64, bottom + 57, 32, 500, '#835d4b')
    text(ctx, '非彩票凭证', 1010, bottom + 57, 32, 500, '#835d4b', 'right')
  })
}
