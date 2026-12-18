import { toTicket, type Ticket } from './tickets'

type Direction = 'hot' | 'cold'
type Tie = 'small' | 'large'
type Counts = { red_counts: readonly number[]; blue_counts: readonly number[] }

export function ticketFacts(ticket: Ticket) {
  const pick = toTicket(ticket)
  if (!pick) throw new Error('请核对这一注的红球和蓝球')
  const { reds } = pick
  const zones: [number, number, number] = [0, 0, 0]
  const runs: number[][] = []
  const tails = new Map<number, number[]>()
  for (const n of reds) {
    zones[Math.floor((n - 1) / 11)]++
    const run = runs.at(-1)
    if (run && run.at(-1) === n - 1) run.push(n)
    else runs.push([n])
    const tail = n % 10
    tails.set(tail, [...(tails.get(tail) ?? []), n])
  }
  return {
    sum: reds.reduce((sum, n) => sum + n, 0),
    span: reds[5] - reds[0],
    odd: reds.filter(n => n % 2 === 1).length,
    small: reds.filter(n => n <= 16).length,
    zones,
    runs: runs.filter(group => group.length >= 2),
    tails: [...tails.values()].filter(group => group.length >= 2),
  }
}

// The tie-break decides which balls cross a cut-off. Equal counts always
// share their rank, e.g. 1, 1, 3, even when ties prefer the larger ball.
export function frequencyRank(counts: readonly number[], direction: Direction = 'hot', tie: Tie = 'small') {
  const balls = Array.from(counts, (count, i) => {
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('开出次数无效')
    return { number: i + 1, count, rank: 0 }
  })
  balls.sort((a, b) => (direction === 'hot' ? b.count - a.count : a.count - b.count) ||
    (tie === 'small' ? a.number - b.number : b.number - a.number))
  balls.forEach((ball, i) => {
    const previous = balls[i - 1]
    ball.rank = previous?.count === ball.count ? previous.rank : i + 1
  })
  return balls
}

export function rankedTicket(stats: Counts, direction: Direction, tie: Tie): Ticket {
  if (stats.red_counts.length !== 33 || stats.blue_counts.length !== 16) throw new Error('红蓝球统计不完整')
  const reds = frequencyRank(stats.red_counts, direction, tie).slice(0, 6).map(ball => ball.number)
  const blue = frequencyRank(stats.blue_counts, direction, tie)[0].number
  return { reds: reds.sort((a, b) => a - b), blue }
}
