import { validDraft } from './book'
import type { Draw } from './draw'
import type { Draft } from './picker'
import type { Ticket } from './tickets'
import { trendStats } from './trendStats'

function overlap(a: Ticket, b: Ticket) {
  const reds = a.reds.filter(n => b.reds.includes(n)).length
  const blue = Number(a.blue === b.blue)
  return { reds, blue, total: reds + blue }
}

// The comparison is a snapshot. Adding one of the tickets to the sheet later
// must not change the original coverage, sample or comparisons in this card.
export function compareStrategies(tickets: readonly Ticket[], saved: readonly Ticket[], history: readonly Draw[]) {
  const sample = trendStats(history)
  const rows = tickets.map(ticket => {
    const zones = [0, 0, 0]
    for (const n of ticket.reds) zones[Math.floor((n - 1) / 11)]++
    const closest = saved.map((other, index) => ({ ...overlap(ticket, other), index: index + 1 }))
      .sort((a, b) => b.total - a.total)[0]
    return {
      zones, sum: ticket.reds.reduce((sum, n) => sum + n, 0),
      odd: ticket.reds.filter(n => n % 2 !== 0).length, closest,
      // Count occurrences with multiplicity, never as a probability or score.
      redCount: sample?.verified ? ticket.reds.reduce((sum, n) => sum + sample.reds[n - 1].count, 0) : null,
      blueCount: sample?.verified ? sample.blues[ticket.blue - 1].count : null,
    }
  })
  const pairs = tickets.flatMap((ticket, i) => tickets.slice(i + 1).map((other, offset) => ({
    first: i + 1, second: i + offset + 2, ...overlap(ticket, other),
  })))
  return {
    rows, pairs, saved: saved.length, skipped: sample?.skipped ?? history.length,
    reds: new Set(tickets.flatMap(ticket => ticket.reds)).size,
    blues: new Set(tickets.map(ticket => ticket.blue)).size,
  }
}

// Require the original and current manual restrictions. A one-turn condition
// affects the proposed tickets only, never the rules on the editable chart.
export function placementRules(ticket: Ticket, original: Draft, current: Draft): Draft | null {
  const merge = (a: readonly number[], b: readonly number[]) => [...new Set([...a, ...b])].sort((x, y) => x - y)
  if (original.locked.blue && current.locked.blue && original.locked.blue !== current.locked.blue) return null
  const result: Draft = {
    origin: 'ai', pick: ticket,
    locked: { reds: merge(original.locked.reds, current.locked.reds), blue: original.locked.blue ?? current.locked.blue },
    excluded: {
      reds: merge(original.excluded.reds, current.excluded.reds),
      blues: merge(original.excluded.blues, current.excluded.blues),
    },
  }
  return validDraft(result) ? result : null
}
