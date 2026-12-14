import type { Selection } from './chart'
import { hasResult, type Draw } from './draw'

export type Ticket = { reds: readonly number[]; blue: number }
export type Sheet = { code: string; picks: readonly Ticket[] }
export type Hits = { reds: readonly number[]; blue: boolean }

// Validate at the boundary. Sorting a copy keeps the original draft and past snapshots intact.
export function toTicket(pick: Selection): Ticket | null {
  if (!Array.isArray(pick?.reds) || pick.reds.length !== 6 || pick.blue === null || !Number.isInteger(pick.blue)
    || pick.blue < 1 || pick.blue > 16) return null
  const reds = [...pick.reds].sort((a, b) => a - b)
  if (reds.some((n, i) => !Number.isInteger(n) || n < 1 || n > 33 || n === reds[i - 1])) return null
  return { reds, blue: pick.blue }
}

export function ticketKey(pick: Selection): string | null {
  const ticket = toTicket(pick)
  return ticket ? ticket.reds.join(',') + '+' + ticket.blue : null
}

export function ticketIndex(sheet: Sheet, code: string, pick: Selection): number {
  if (sheet.code !== code) return -1
  const key = ticketKey(pick)
  return key === null ? -1 : sheet.picks.findIndex(entry => entry.blue === pick.blue && ticketKey(entry) === key)
}

export function containsTicket(sheet: Sheet, code: string, pick: Ticket) {
  return ticketIndex(sheet, code, pick) !== -1
}

// Accept only a validated, matching draw. Never change the saved sheet on a correction.
export function checkSheet(sheet: Sheet, draw: Draw): Hits[] | null {
  if (sheet.code !== draw.code || !hasResult(draw)) return null
  const hits: Hits[] = []
  for (const pick of sheet.picks) {
    const ticket = toTicket(pick)
    if (!ticket) return null
    hits.push({ reds: ticket.reds.filter(n => draw.reds.includes(n)), blue: ticket.blue === draw.blue })
  }
  return hits
}

export function parseSample(text: string): Ticket | null {
  const normalized = text.normalize('NFKC').trim()
  if (!/^\d{1,2}(?:[\s,、]+\d{1,2}){5}(?:\s*\+\s*|[\s,、]+)\d{1,2}$/.test(normalized)) return null
  const numbers = normalized.split(/[\s,、+]+/).map(Number)
  return toTicket({ reds: numbers.slice(0, 6), blue: numbers[6] })
}
