import type { Turn } from '../features/AssistantChat'
import { editProblem } from './assistantFollow'
import { validDraft } from './book'
import type { Draft } from './picker'
import type { PlanChange } from './planChange'
import { validPlan } from './planIdentity'
import { checkSolution, solutionOutcomes } from './solveCheck'
import { ticketKey, toTicket, type Ticket } from './tickets'

const invalid = '原方案或核验依据不完整，请重新打开对话。'
const conflict = '新号码与原方案的必须条件冲突。'

function validEvidence({ solveResult, statistics, tickets, instruction }: Turn) {
  if (!solveResult) return !instruction.solve
  return tickets && statistics && checkSolution(solveResult, tickets, statistics, instruction.solve)
}

// A revised card keeps the evidence and the constraints, never the previous
// model's cost, fallback state or claims about which preferences were met.
export function reevaluate(source: Turn, tickets: Ticket[]): Turn['solveResult'] {
  const { solveResult: receipt, statistics: stats } = source
  if (!validEvidence(source)) throw new Error(invalid)
  if (!receipt) return
  const met = solutionOutcomes(receipt.spec, tickets, receipt.previous, stats!)
  const next = { ...receipt, met, requests: 0, fallback: false }
  if (!checkSolution(next, tickets, stats!)) throw new Error(conflict)
  return next
}

function violates(tickets: Ticket[], { locked, excluded }: Draft) {
  return tickets.some(({ reds, blue }) => locked.reds.some(n => !reds.includes(n)) ||
    (locked.blue !== null && locked.blue !== blue) || reds.some(n => excluded.reds.includes(n)) ||
    excluded.blues.includes(blue))
}

function validGroup(turn: Turn) {
  const { plan, tickets, instruction } = turn
  return !turn.memory && !turn.ticket && plan && tickets && tickets.length >= 2 && validPlan(plan, tickets.length) &&
    (instruction.count == null || instruction.count === tickets.length) && validDraft(instruction.draft) &&
    tickets.every(ticket => {
      const parsed = toTicket(ticket)
      return parsed && parsed.reds.every((n, i) => n === ticket.reds[i])
    }) && new Set(tickets.map(ticketKey)).size === tickets.length && validEvidence(turn)
}

export function previewChange(source: Turn, change: PlanChange, current: Draft, restore?: Turn): Ticket[] | string {
  if (change.notice) return change.notice
  const { tickets, plan, instruction: { action, draft } } = source
  if (!tickets || !plan || !validGroup(source) || !validDraft(current)) return invalid
  // In a completion request the entire initial selection had to be retained.
  const original = action === 'complete' ? { ...draft, locked: draft.pick } : draft
  if (violates(tickets, original)) return invalid

  function assess(next: Ticket[]): string | number {
    if (new Set(next.map(ticketKey)).size !== next.length) return '修改后会与同组其他注重复，请换一个号码。'
    if (violates(next, original)) return '修改后与原方案的保留或排除条件冲突。'
    if (violates(next, current)) return '整组号码与图上的锁定或排除条件冲突，请先调整。'
    const receipt = source.solveResult
    if (!receipt) return 0
    const met = solutionOutcomes(receipt.spec, next, receipt.previous, source.statistics!)
    const failed = met.findIndex((ok, i) => !ok && !receipt.spec.rules[i].soft)
    if (failed >= 0) return '与原方案第 ' + (failed + 1) + ' 项必须条件冲突，请查看逐项核验。'
    return met.filter(Boolean).length
  }

  if (change.kind === 'undo') {
    if (!restore?.plan || !restore.tickets || !validGroup(restore) || restore.plan.set_id !== plan.set_id ||
        restore.plan.revision !== (change.revision ?? plan.parent_revision) ||
        restore.tickets.length !== tickets.length || plan.ticket_ids.some((id, i) => restore.plan!.ticket_ids[i] !== id)) {
      return '没有匹配的原版本，请核对组号、版号和注序。'
    }
    const next = restore.tickets
    if (next.every((t, i) => ticketKey(t) === ticketKey(tickets[i]))) return '当前号码与要恢复的版本相同。'
    const result = assess(next)
    return typeof result === 'string' ? result : structuredClone(next)
  }

  const { position, color, replacement } = change
  if (change.kind !== 'edit' || restore || (color !== 'red' && color !== 'blue') ||
      !position || !Number.isInteger(position) || !tickets[position - 1]) return '请核对要修改的注序和球色。'
  const old = tickets[position - 1]
  const remove = change.remove ?? (color === 'blue' ? old.blue : undefined)
  if (remove == null) return '请指定要换掉的红球。'
  const edit = { color, remove, replace_with: replacement }
  const problem = editProblem(old, edit, original) || editProblem(old, edit, current)
  if (problem) return problem

  // With no explicit target, try every other ball once, starting just after
  // the old number. Retain the first option on tied preference counts.
  const limit = color === 'red' ? 33 : 16
  let best: Ticket[] | undefined
  let score = -1
  for (let step = 1; step < limit; step++) {
    const target = replacement ?? ((remove - 1 + step) % limit + 1)
    if (color === 'red' && old.reds.includes(target)) continue
    const changed = color === 'blue' ? { reds: old.reds, blue: target } :
      { reds: old.reds.map(n => n === remove ? target : n).sort((a, b) => a - b), blue: old.blue }
    const next = tickets.map((ticket, i) => i === position - 1 ? changed : ticket)
    const result = assess(next)
    if (typeof result === 'string') {
      if (replacement != null) return result
      continue
    }
    if (result > score) {
      best = next
      score = result
    }
    if (replacement != null || score === (source.solveResult?.spec.rules.length ?? 0)) break
  }
  return best ? structuredClone(best) : '保留其他号码后没有符合全部必须条件的替换号码，请检查锁定和排除。'
}
