import type { components } from '../data/api.generated'
import { hasResult, type Draw } from './draw'
import { ticketFacts } from './ticketFacts'
import { ticketKey, type Ticket } from './tickets'

type Api = components['schemas']
type Rule = Api['SolveRule']
type Spec = Api['SolveSpec']
type Result = Api['SolveResult']
type Stats = Api['DrawFrequencies']
type Request = { spec: Spec; previous?: Draw }

const within = (n: number, low: number, high: number) => Number.isInteger(n) && n >= low && n <= high
const equal = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((v, i) => v === b[i])

function validTicket(ticket: Ticket) {
  return ticket && Array.isArray(ticket.reds) && ticket.reds.length === 6 && within(ticket.blue, 1, 16) &&
    ticket.reds.every((n, i) => within(n, 1, 33) && (!i || n > ticket.reds[i - 1]))
}

function validStats(stats: Stats) {
  const series = (numbers: number[], size: number, draws: number) => Array.isArray(numbers) && numbers.length === size &&
    numbers.every(n => within(n, 0, stats.sample_size)) && numbers.reduce((a, b) => a + b, 0) === stats.sample_size * draws
  return stats && within(stats.sample_size, 1, 100) && series(stats.red_counts, 33, 6) && series(stats.blue_counts, 16, 1)
}

function validRule(rule: Rule, count: number) {
  if (!rule || !within(rule.target, 0, count) || typeof rule.soft !== 'boolean' || !Array.isArray(rule.values)) return false
  const { kind, target, values } = rule
  const [a, b] = values
  const one = (low: number, high: number) => values.length === 1 && within(a, low, high)
  switch (kind) {
    case 'odd':
    case 'small': return one(0, 6)
    case 'zones': return values.length === 3 && values.every(n => within(n, 0, 6)) && a + b + values[2] === 6
    case 'sum':
    case 'span': return values.length === 2 && within(a, 0, 999) && within(b, a, 999)
    case 'blue_odd': return one(0, 1)
    case 'run': return one(1, 6)
    case 'frequency': return values.length === 2 && within(a, 1, 6) && within(b, 1, 100)
    case 'overlap': return target === 0 && count > 1 && one(0, 6)
    case 'distinct_blue': return target === 0 && count > 1 && !values.length
    case 'avoid_previous': return target === 0 && !values.length
    case 'keep_red':
    case 'avoid_red':
    case 'keep_blue':
    case 'avoid_blue': {
      const max = kind.endsWith('_blue') ? 16 : 33
      return values.length > 0 && values.length <= max && new Set(values).size === values.length &&
        values.every(n => within(n, 1, max))
    }
    default: return false
  }
}

export function validSolveSpec(spec: Spec) {
  return !!spec && within(spec.count, 1, 5) && Array.isArray(spec.rules) &&
    within(spec.rules.length, 1, 40) && spec.rules.every(rule => validRule(rule, spec.count))
}

function sameSpec(spec: Spec, expected: Spec) {
  return spec.count === expected.count && spec.rules.length === expected.rules.length && spec.rules.every((rule, i) => {
    const approved = expected.rules[i]
    return rule.kind === approved.kind && rule.target === approved.target && rule.soft === approved.soft &&
      equal(rule.values, approved.values)
  })
}

// Compare all unordered pairs, including non-neighbours and the final pair.
export function ticketPairs(tickets: readonly Ticket[]) {
  return tickets.flatMap((left, i) => tickets.slice(i + 1).map((right, j) => ({
    first: i + 1, second: i + j + 2,
    reds: left.reds.filter(n => right.reds.includes(n)),
    sameBlue: left.blue === right.blue,
  })))
}

export function frequentReds(ticket: Ticket, stats: Stats, minimum: number) {
  return ticket.reds.filter(n => stats.red_counts[n - 1] >= minimum)
}

function checkOne(rule: Rule, ticket: Ticket, facts: ReturnType<typeof ticketFacts>, previous: Ticket | null, stats: Stats) {
  const [a, b] = rule.values
  switch (rule.kind) {
    case 'odd': return facts.odd === a
    case 'small': return facts.small === a
    case 'zones': return equal(facts.zones, rule.values)
    case 'sum': return within(facts.sum, a, b)
    case 'span': return within(facts.span, a, b)
    case 'run': return facts.runs.every(run => run.length <= a)
    case 'blue_odd': return ticket.blue % 2 === a
    case 'keep_red': return rule.values.every(n => ticket.reds.includes(n))
    case 'avoid_red': return !rule.values.some(n => ticket.reds.includes(n))
    case 'keep_blue': return rule.values.includes(ticket.blue)
    case 'avoid_blue': return !rule.values.includes(ticket.blue)
    case 'avoid_previous': return !!previous && previous.blue !== ticket.blue &&
      !ticket.reds.some(n => previous.reds.includes(n))
    case 'frequency': return frequentReds(ticket, stats, b).length >= a
    default: return false
  }
}

// Archives have no request. Their frozen draw and per-ball counts remain
// the evidence even if a new issue has since become the previous draw.
export function checkSolution(result: Result, tickets: readonly Ticket[], stats: Stats, request?: Request): boolean {
  if (!result?.spec || !validStats(stats)) return false
  const { previous, previous_issue: issue, spec, met, requests, fallback } = result
  const { count, rules } = spec
  if (!within(requests, 0, 2) || typeof fallback !== 'boolean' || (!requests && fallback) ||
      !validSolveSpec(spec) || !Array.isArray(tickets) || tickets.length !== count || !tickets.every(validTicket) ||
      new Set(tickets.map(ticketKey)).size !== count ||
      !Array.isArray(met) || met.length !== rules.length || (request && !sameSpec(spec, request.spec))) return false
  if (rules.some(rule => rule.kind === 'avoid_previous')) {
    if (!previous || !validTicket(previous) || typeof issue !== 'string' || !/^\d+$/.test(issue)) return false
    const row = request?.previous
    if (request && (row?.resultState !== 'verified' || row.code !== issue || !Array.isArray(row.reds) || !hasResult(row) ||
        previous.blue !== row.blue || !equal(previous.reds, row.reds))) return false
  } else if (previous !== null || issue !== null || request?.previous) return false

  const outcomes = solutionOutcomes(spec, tickets, previous, stats)
  return outcomes.every((ok, i) => met[i] === ok && (rules[i].soft || ok))
}

// Revisions use the same frozen draw and frequency table as the original.
export function solutionOutcomes(spec: Spec, tickets: readonly Ticket[], previous: Ticket | null, stats: Stats) {
  const pairs = ticketPairs(tickets)
  const facts = tickets.map(ticketFacts)
  return spec.rules.map(rule =>
    rule.kind === 'overlap' ? pairs.every(pair => pair.reds.length <= rule.values[0])
      : rule.kind === 'distinct_blue' ? pairs.every(pair => !pair.sameBlue)
      : tickets.every((ticket, j) => (rule.target !== 0 && rule.target !== j + 1) ||
        checkOne(rule, ticket, facts[j], previous, stats))
  )
}
