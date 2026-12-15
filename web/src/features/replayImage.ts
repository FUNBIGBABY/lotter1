import { digits } from '../domain/chart'
import { live } from '../trialModes'
import { hasResult, type Draw } from '../domain/draw'
import { imageFilename, validDate } from '../domain/exportSheet'
import { checkSheet, toTicket, type Hits, type Ticket } from '../domain/tickets'
import { renderNumbers } from './sheetImage'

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
    (source !== 'snapshot' && (live || import.meta.env.MODE === 'guest' || source !== 'sample'))) throw new Error('回放期次无效，请重新读取。')
  const trial = ticket && toTicket(ticket)
  if (ticket && !trial) throw new Error('回放试选号码无效，请重新选择。')
  if (result && (result.code !== code || result.date !== date ||
    result.resultState !== 'verified' || !hasResult(result))) throw new Error('回放结果与目标期不符，请重新读取。')
  const answer = result && toTicket(result)
  if (!trial && !answer) throw new Error('请先试选完整一注或揭晓结果。')
  const hits = trial && result ? checkSheet({ code, picks: [trial] }, result)![0] : null
  return { code, date, trial, answer, hits, source, filename: imageFilename }
}

type Page = ReturnType<typeof replayImage>
const score = (hits: Hits) => '命中 ' + hits.reds.length + ' 红 ' + Number(hits.blue) + ' 蓝'
const numbers = ({ reds, blue }: Ticket) => '红球 ' + reds.map(digits).join(' ') + '，蓝球 ' + digits(blue)

export function replayDescription(page: Page) {
  const parts = ['历史回放', '双色球第 ' + page.code + ' 期', page.date]
  if (import.meta.env.MODE !== 'guest' && page.source === 'sample') parts.push('演示数据')
  if (page.answer) parts.push('开奖号码 ' + numbers(page.answer))
  if (page.trial) parts.push('我的试选 ' + numbers(page.trial))
  if (page.hits) parts.push(score(page.hits))
  return parts.join('，')
}

export function renderReplay(page: Page) {
  // Keep labels, hit information and draw metadata in the preview only.
  return renderNumbers([page.answer, page.trial].filter((pick): pick is Ticket => pick !== null))
}
