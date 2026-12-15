import { validDraft } from './book'
import type { Color } from './chart'
import type { Draw } from './draw'
import type { Draft } from './picker'
import { describePreferences, updatePreferences, type Preference } from './preferences'
import { ticketKey, type Ticket } from './tickets'
import { trendStats } from './trendStats'

export type StrategyKind = 'balanced' | 'hot' | 'spread'
export type StrategyInput = {
  draft: Draft
  history: readonly Draw[]
  saved: readonly Ticket[]
  previous?: readonly Ticket[]
  preferences: readonly Preference[]
  once: readonly Preference[]
  keepPick: boolean
  kinds: readonly StrategyKind[]
  variant: number
}
export type StrategyBatch = {
  picks: { kind: StrategyKind; ticket: Ticket }[]
  applied: Preference[]
  skipped: Preference[]
  conflicts: Preference[]
  verified: number
  rules: Draft
  notes: string[]
}

const ascending = (a: number, b: number) => a - b
const names = { balanced: '均衡', hot: '热号', spread: '分散' }

// Merge each colour in the same order as the account service, with explicit
// one-off instructions in front. No inferred locks are carried to the chart.
function pool(color: Color, input: StrategyInput, batch: StrategyBatch) {
  const { draft, keepPick, once, preferences } = input
  const red = color === 'red'
  const size = red ? 33 : 16, slots = red ? 6 : 1
  const numbers = (s: Draft['pick']) => red ? s.reds : s.blue === null ? [] : [s.blue]
  const fixed = new Set(numbers(keepPick ? draft.pick : draft.locked))
  const locked = new Set(numbers(draft.locked))
  const blocked = new Set(red ? draft.excluded.reds : draft.excluded.blues)
  function apply(p: Preference) {
    const [target, conflict, limit] = p.choice === 'exclude'
      ? [blocked, fixed, size - slots] as const : [fixed, blocked, slots] as const
    if (conflict.has(p.num) || (target.size >= limit && !target.has(p.num))) return false
    target.add(p.num)
    return true
  }
  const rules = (items: readonly Preference[]) => items.filter(p => p.color === color)
    .sort((a, b) => Number(a.choice === 'like') - Number(b.choice === 'like') || a.num - b.num)
  const omitted = []
  for (const rule of rules(once)) {
    if (apply(rule)) continue
    if (rule.choice !== 'like') return `本次「${describePreferences([rule])}」与锁定、排除或保留的试选冲突，请调整后再试。`
    omitted.push(rule)
  }
  if (omitted.length) batch.notes.push('本次受选号条件限制，已跳过「' + describePreferences(omitted) + '」。')
  const memory = rules(preferences)
  const required = memory.filter(p => p.choice === 'keep' && !blocked.has(p.num))
  const overflow = new Set([...locked, ...required.map(p => p.num)]).size > slots
  for (const rule of memory) {
    if (apply(rule)) batch.applied.push(rule)
    else {
      batch.skipped.push(rule)
      if ((rule.choice === 'exclude' && locked.has(rule.num)) ||
          (rule.choice === 'keep' && !blocked.has(rule.num) && overflow)) batch.conflicts.push(rule)
    }
  }
  const free = Array.from({ length: size }, (_, i) => i + 1).filter(n => !fixed.has(n) && !blocked.has(n))
  return { fixed: [...fixed], free }
}

function imbalance(reds: readonly number[]) {
  const zones = [0, 0, 0]
  let odd = 0
  for (const n of reds) {
    zones[Math.floor((n - 1) / 11)]++
    odd += n % 2
  }
  return (odd - 3) ** 2 + zones.reduce((sum, count) => sum + (count - 2) ** 2, 0)
}

// A balanced ticket uses six possible groups (3 zones × 2 parities). Rank
// their feasible allocations first, at most C(11,5) = 462, not C(33,6) rows.
function allocations(fixed: number[], free: number[], balanced: boolean) {
  const needed = 6 - fixed.length
  if (!balanced) return [Array<number[]>(needed).fill(free)]
  const groups: number[][] = Array.from({ length: 6 }, () => [])
  for (const n of free) groups[Math.floor((n - 1) / 11) * 2 + n % 2].push(n)
  const choices: { slots: number[][]; score: number }[] = []
  function visit(i: number, slots: number[][]) {
    if (slots.length === needed) {
      // Members of a group are interchangeable for both parts of the score.
      choices.push({ slots, score: imbalance([...fixed, ...slots.map(group => group[0])]) })
      return
    }
    if (i === groups.length) return
    const group = groups[i]
    for (let n = 0; n <= Math.min(group.length, needed - slots.length); n++) {
      visit(i + 1, [...slots, ...Array<number[]>(n).fill(group)])
    }
  }
  visit(0, [])
  return choices.sort((a, b) => a.score - b.score).map(c => c.slots)
}

// Slots from the same group are contiguous. Increasing indices produce each
// legal combination only once, so even many duplicate checks require no retry.
function* fill(slots: number[][], start = 0): Generator<number[]> {
  if (!slots.length) { yield []; return }
  const [group, ...rest] = slots
  const left = slots.filter(g => g === group).length
  for (let i = start; i <= group.length - left; i++) {
    for (const tail of fill(rest, group === rest[0] ? i + 1 : 0)) yield [group[i], ...tail]
  }
}

function firstUnused(kind: StrategyKind, fixed: number[], reds: number[], blues: number[], used: Set<string>,
  previous: Set<string>) {
  let fallback: Ticket | undefined
  for (const slots of allocations(fixed, reds, kind === 'balanced')) {
    for (const row of fill(slots)) {
      const sorted = [...fixed, ...row].sort(ascending)
      for (const blue of blues) {
        const ticket = { reds: sorted, blue }
        const key = ticketKey(ticket)!
        if (used.has(key)) continue
        if (!previous.has(key)) return ticket
        fallback ??= ticket
      }
    }
  }
  return fallback
}

// Interleave tied numbers instead of always starting at 01. The modulus is
// prime and larger than both pools, so each number gets a distinct position.
function rank(values: number[], score: (n: number) => number, variant: number) {
  const order = [...values].sort((a, b) => (a * 8) % 37 - (b * 8) % 37)
  const offset = variant % (order.length || 1)
  return [...order.slice(offset), ...order.slice(0, offset)].sort((a, b) => score(a) - score(b))
}

export function strategyPicks(input: StrategyInput): StrategyBatch | string {
  const { kinds, draft, history, saved, variant } = input
  if (!kinds.length || kinds.length > 3 || kinds.some(kind => !Object.hasOwn(names, kind))) {
    return '请选择一至三注选号策略。'
  }
  if (!validDraft(draft) || !Number.isSafeInteger(variant) || variant < 0) return '请核对试选和选号规则。'
  for (const items of [input.once, input.preferences]) {
    const checked = updatePreferences([], items)
    if (typeof checked === 'string') return checked
  }
  const stats = trendStats(history)
  const batch: StrategyBatch = {
    picks: [], applied: [], skipped: [], conflicts: [],
    verified: stats?.verified ?? 0, rules: draft, notes: [],
  }
  const red = pool('red', input, batch)
  if (typeof red === 'string') return red
  const blue = pool('blue', input, batch)
  if (typeof blue === 'string') return blue
  const used = new Set<string>()
  const redUses = Array<number>(34).fill(0), blueUses = Array<number>(17).fill(0)
  function track(ticket: Ticket) {
    const key = ticketKey(ticket)
    if (!key) return false
    used.add(key)
    for (const n of ticket.reds) redUses[n]++
    blueUses[ticket.blue]++
    return true
  }
  if (!saved.every(track)) return '请核对本期号码单。'
  const previous = new Set<string>()
  for (const ticket of input.previous ?? []) {
    const key = ticketKey(ticket)
    if (key) previous.add(key)
  }
  const notes = new Set(batch.notes)
  // Generate spread last so it sees the other strategies regardless of display order.
  const order = kinds.map((kind, i) => ({ kind, i }))
    .sort((a, b) => Number(a.kind === 'spread') - Number(b.kind === 'spread'))
  const results: (Ticket | undefined)[] = []
  for (const { kind, i } of order) {
    if (kind === 'hot' && !batch.verified) {
      notes.add('当前范围没有已核实的开奖，无法生成热号方案。')
      continue
    }
    const score = (uses: number[], counts?: { count: number }[]) => (n: number) =>
      kind === 'spread' ? uses[n] : kind === 'hot' ? -counts![n - 1].count : 0
    const reds = rank(red.free, score(redUses, stats?.reds), variant + i)
    const blues = blue.fixed.length ? blue.fixed : rank(blue.free, score(blueUses, stats?.blues), variant + i)
    const ticket = firstUnused(kind, red.fixed, reds, blues, used, previous)
    if (!ticket) {
      notes.add('当前限制下没有更多不同组合，已跳过与本期号码单或本批候选重复的方案。')
      continue
    }
    if (previous.has(ticketKey(ticket)!)) notes.add('当前条件下没有更多新组合，本批含有与上一批完全相同的候选。')
    if (kind === 'balanced' && imbalance(ticket.reds)) notes.add('受选号条件或去重限制，均衡方案已尽量接近奇偶 3∶3、三区 2∶2∶2。')
    track(ticket)
    results[i] = ticket
  }
  results.forEach((ticket, i) => {
    if (ticket) batch.picks.push({ kind: kinds[i], ticket })
  })
  batch.notes = [...notes]
  return batch.picks.length ? batch : batch.notes.join('')
}
