import { digits } from './chart'
import type { Draw } from './draw'
import { toTicket, type Sheet } from './tickets'

export const pageSize = 15
export const imageFilename = '号码.png'
export const archiveFilename = '号码.zip'
export type ExportSheet = Sheet & { date: string; demo: boolean }
export type ExportPage = ExportSheet & {
  total: number
  offset: number
  page: number
  pages: number
  filename: string
}

export function validDate(value: string) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const midnight = new Date(value + 'T00:00:00Z')
  return Number.isFinite(midnight.getTime()) && midnight.toISOString().slice(0, 10) === value
}

// Build a private copy from confirmed numbers only. Never spread book or entry metadata into the image.
export function exportSheet(sheet: Sheet, { code, date }: Pick<Draw, 'code' | 'date'>, demo = true): ExportSheet {
  if (typeof code !== 'string' || !/^\d+$/.test(code) || sheet.code !== code) {
    throw new Error('号码单与当前期号不匹配，请重新选择')
  }
  if (!validDate(date)) throw new Error('开奖日期无效，暂时无法生成图片')
  if (!Array.isArray(sheet.picks) || !sheet.picks.length) throw new Error('请先加入至少一注号码')
  const picks = Array.from(sheet.picks, (pick, i) => {
    const ticket = Array.isArray(pick?.reds) && toTicket(pick)
    if (!ticket) throw new Error('第 ' + (i + 1) + ' 注号码无效，请检查后再试')
    return ticket
  })
  return { code, date, picks, demo }
}

export function exportPage({ code, date, picks, demo }: ExportSheet, page: number): ExportPage {
  const total = picks.length
  const pages = Math.ceil(total / pageSize)
  if (!Number.isInteger(page) || page < 1 || page > pages) throw new Error('图片页码超出范围')
  const offset = (page - 1) * pageSize
  return {
    code, date, total, offset, page, pages, demo,
    picks: picks.slice(offset, offset + pageSize),
    filename: pages > 1 ? '号码-' + digits(page) + '.png' : imageFilename,
  }
}
