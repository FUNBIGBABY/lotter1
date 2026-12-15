import { columns, type Color } from './chart'
import type { Preference } from './preferences'
import { ticketKey, type Ticket } from './tickets'

// Count distinct saved tickets, not draws or chat candidates. Keep the evidence
// separate so a confirmed preference never includes counts or source tickets.
export function learnPreferences(saved: readonly Ticket[], current: readonly Preference[]) {
  const seen = new Set<string>()
  const counts = columns.map(() => 0)
  for (const ticket of saved) {
    const key = ticketKey(ticket)
    if (!key || seen.has(key)) continue
    seen.add(key)
    for (const n of ticket.reds) counts[n - 1]++
    counts[32 + ticket.blue]++
  }

  function top(color: Color, limit: number) {
    const available = columns.flatMap((ball, i) => {
      if (ball.color !== color || counts[i] < 2 || current.some(p => p.color === color && p.num === ball.n)) return []
      const preference: Preference = { color, num: ball.n, choice: 'like' }
      return [{ preference, count: counts[i] }]
    })
    return available.sort((a, b) => b.count - a.count || a.preference.num - b.preference.num).slice(0, limit)
  }

  return { sample: seen.size, suggestions: [...top('red', 3), ...top('blue', 1)] }
}
