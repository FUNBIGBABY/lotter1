import type { Selection } from './chart'
import { hasResult, type Draw } from './draw'

export type Ticket = { reds: readonly number[]; blue: number }
export type Sheet = { code: string; picks: readonly Ticket[] }
export type Hits = { reds: readonly number[]; blue: boolean }

// Validate at the boundary. Sorting a copy keeps the original draft and past snapshots intact.
export function toTicket(pick: Selection): Ticket | null {
  if (pick.reds.length !== 6 || pick.blue === null || !Number.isInteger(pick.blue)
    || pick.blue < 1 || pick.blue > 16) return null
  const reds = [...pick.reds].sort((a, b) => a - b)
  if (reds.some((n, i) => !Number.isInteger(n) || n < 1 || n > 33 || n === reds[i - 1])) return null
  return { reds, blue: pick.blue }
}

export function containsTicket(sheet: Sheet, code: string, pick: Ticket) {
  if (sheet.code !== code) return false
  const key = (entry: Ticket) => toTicket(entry)?.reds.join(',')
  const reds = key(pick)
  return reds !== undefined && sheet.picks.some(p => p.blue === pick.blue && key(p) === reds)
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
