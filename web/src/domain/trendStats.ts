import { hasResult, type Draw } from './draw'
import { toTicket, type Ticket } from './tickets'

export type BallStats = {
  number: number
  count: number
  lastCode: string | null
  omission: number | null
  exact: boolean
}

export type Heat = { hot: number[]; cold: number[]; equal: boolean }

type Distribution = {
  odd: number
  even: number
  small: number
  large: number
  zones: [number, number, number]
}

export type DrawStats = Ticket & Distribution & {
  code: string
  date: string
  sum: number
  consecutive: number[]
  repeat: number[] | null
}

export type Summary = Distribution & {
  minSum: number
  maxSum: number
  averageSum: number
  consecutiveDraws: number
  repeatDraws: number
  comparableDraws: number
}

export type TrendStats = {
  verified: number
  skipped: number
  gaps: number
  reds: BallStats[]
  blues: BallStats[]
  redHeat: Heat
  blueHeat: Heat
  draws: DrawStats[]
  summary: Summary | null
}

export type HistoryMatch = { draw: DrawStats; reds: number[]; blue: boolean; hits: number }
export type HistoryMatches = {
  rows: HistoryMatch[]
  exact: HistoryMatch[]
  best: HistoryMatch[]
  maxHits: number
}

function describe(row: Draw & { blue: number }, previous?: DrawStats): DrawStats {
  const reds = [...row.reds]
  const odd = reds.filter(n => n % 2 === 1).length
  const small = reds.filter(n => n <= 16).length
  const zones: Distribution['zones'] = [0, 0, 0]
  for (const n of reds) zones[Math.floor((n - 1) / 11)]++
  return {
    code: row.code, date: row.date, reds, blue: row.blue,
    sum: reds.reduce((total, n) => total + n, 0),
    odd, even: 6 - odd, small, large: 6 - small, zones,
    consecutive: reds.filter((n, i) => n - reds[i - 1] === 1 || reds[i + 1] - n === 1),
    repeat: previous ? reds.filter(n => previous.reds.includes(n)) : null,
  }
}

function summarize(draws: DrawStats[]): Summary | null {
  if (!draws.length) return null
  const sums = draws.map(row => row.sum)
  const result: Summary = {
    minSum: Math.min(...sums), maxSum: Math.max(...sums),
    averageSum: sums.reduce((total, sum) => total + sum, 0) / sums.length,
    odd: 0, even: 0, small: 0, large: 0, zones: [0, 0, 0],
    consecutiveDraws: 0, repeatDraws: 0, comparableDraws: 0,
  }
  for (const row of draws) {
    result.odd += row.odd
    result.even += row.even
    result.small += row.small
    result.large += row.large
    row.zones.forEach((value, i) => { result.zones[i] += value })
    if (row.consecutive.length) result.consecutiveDraws++
    if (row.repeat !== null) result.comparableDraws++
    if (row.repeat?.length) result.repeatDraws++
  }
  return result
}

function heat(balls: BallStats[]): Heat {
  const counts = balls.map(ball => ball.count)
  const high = Math.max(...counts), low = Math.min(...counts)
  if (high === low) return { hot: [], cold: [], equal: true }
  const at = (count: number) => balls.filter(ball => ball.count === count).map(ball => ball.number)
  return { hot: at(high), cold: at(low), equal: false }
}

// Only the uninterrupted verified suffix can establish a current omission.
// Other verified draws still contribute to the frequency and last known hit.
function ballStats(draws: DrawStats[], suffix: number) {
  const balls = (size: number): BallStats[] => Array.from({ length: size }, (_, i) => ({
    number: i + 1, count: 0, lastCode: null, omission: suffix || null, exact: false,
  }))
  const reds = balls(33), blues = balls(16)
  draws.forEach((draw, i) => {
    function record(ball: BallStats) {
      ball.count++
      if (ball.lastCode !== null) return
      ball.lastCode = draw.code
      if (i < suffix) {
        ball.omission = i
        ball.exact = true
      }
    }
    for (const n of draw.reds) record(reds[n - 1])
    record(blues[draw.blue - 1])
  })
  return { reds, blues, redHeat: heat(reds), blueHeat: heat(blues) }
}

export function trendStats(rows: readonly Draw[]): TrendStats | null {
  if (!rows.length || rows.length > 100) return null
  const seen = new Set<string>()
  const draws: DrawStats[] = []
  let gaps = 0, suffix = 0
  for (const [i, row] of rows.entries()) {
    const older = rows[i - 1]
    if (!/^\d+$/.test(row.code) || seen.has(row.code) || !row.date || (older && row.date <= older.date)) return null
    seen.add(row.code)
    // Official predecessor links determine continuity, including across years.
    if (older && (row.gapBefore || row.previousCode !== older.code)) {
      gaps++
      suffix = 0
    }
    if (row.resultState !== 'verified' || !Array.isArray(row.reds) || !hasResult(row)) {
      suffix = 0
      continue
    }
    draws.push(describe(row, suffix ? draws.at(-1) : undefined))
    suffix++
  }
  draws.reverse()
  return {
    verified: draws.length, skipped: rows.length - draws.length, gaps,
    draws, summary: summarize(draws), ...ballStats(draws, suffix),
  }
}

export function historyMatches(stats: TrendStats, ticket: Ticket): HistoryMatches | null {
  const valid = toTicket(ticket)
  if (!valid || !stats.verified) return null
  const rows = stats.draws.map(draw => {
    const reds = draw.reds.filter(n => valid.reds.includes(n))
    const blue = draw.blue === valid.blue
    return { draw, reds, blue, hits: reds.length + Number(blue) }
  })
  const maxHits = Math.max(...rows.map(row => row.hits))
  return {
    rows, maxHits,
    exact: rows.filter(row => row.hits === 7),
    best: rows.filter(row => row.hits === maxHits),
  }
}
