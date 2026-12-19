import type { components } from '../data/api.generated'
import type { Instruction } from './assistantCommands'
import { editProblem, type Follow, type Reference } from './assistantFollow'
import { validDraft } from './book'
import type { Draft } from './picker'
import { samePlan, validPlan } from './planIdentity'
import type { SolveSpec } from './solveIntent'
import type { Ticket } from './tickets'

export type ConditionEvidence = {
  conditions?: SolveSpec
  statistics?: components['schemas']['DrawFrequencies']
  previous?: Ticket | null
}
export type Source = Pick<Instruction, 'action' | 'draft'> & ConditionEvidence & { reviewRequired?: boolean }
type Turn = {
  instruction: Pick<Instruction, 'action' | 'draft'>
  solveResult?: { spec: SolveSpec; previous?: Ticket | null }
  statistics?: ConditionEvidence['statistics']
  conditionEvidence?: ConditionEvidence
  reference?: Reference
  archived?: { issue: string; generation: number }
  ticket: Ticket | null
  tickets?: Ticket[]
  memory?: string
}

// Copy neither the parent draft nor its question, reference, or model usage.
export function editEvidence(source?: ConditionEvidence): ConditionEvidence | undefined {
  if (!source?.conditions) return
  const { conditions, statistics, previous } = source
  return { conditions, statistics, previous }
}

// The original solve receipt is already checked on delivery and archive load.
// A single-ticket edit has a new draft but no new solve receipt.
function sourceOf(turn: Turn, inherited?: ConditionEvidence): Source {
  const { instruction, solveResult, statistics, conditionEvidence, reference } = turn
  const { action, draft } = instruction
  if (solveResult) return { action, draft, conditions: solveResult.spec, statistics, previous: solveResult.previous }
  const receipt = inherited?.conditions ? inherited : reference?.plan?.parent_revision ? conditionEvidence : undefined
  return { action, draft, ...editEvidence(receipt) }
}

// A fresh page read creates a new object even for a card already on screen.
// Only the exact signed edition or its direct parent in this thread can
// contribute evidence. Never add another reference to the implicit targets.
export function conditionSource(turn: Turn, available?: ReadonlyMap<Reference, Source>): Source {
  const { reference, archived } = turn
  const plan = reference?.plan
  if (available && reference?.candidate && plan && validPlan(plan, 1) && !turn.solveResult &&
      !turn.memory && (!archived || (archived.issue === reference.issue && archived.generation === reference.generation))) {
    for (const [ref, source] of available) {
      if (!source.conditions || ref.issue !== reference.issue || ref.generation !== reference.generation ||
          !ref.plan || ref.plan.set_id !== plan.set_id || ref.plan.ticket_ids[0] !== plan.ticket_ids[0]) continue
      if (ref.plan.revision === plan.parent_revision || (ref.token === reference.token && samePlan(ref.plan, plan))) {
        return sourceOf(turn, source)
      }
    }
  }
  return sourceOf(turn)
}

// Recompute on the current thread only. Index by the exact signed card, never
// by a matching set of balls. No prompt text or preference record is copied.
export function assistantContext(thread: readonly Turn[], issue: string, generation: number, hasEarlier = false) {
  const available = new Map<Reference, Source>()
  const implicit: Reference[] = []
  const revisions = new Map<string, Source>()
  let previous: Ticket | null = null
  for (const turn of thread) {
    const { archived, ticket, tickets, reference, memory } = turn
    const current = !archived || (archived.issue === issue && archived.generation === generation)
    if (!current || tickets) previous = null
    else if (ticket) previous = ticket
    if (!current || tickets || memory || !reference || reference.issue !== issue || reference.generation !== generation) {
      // A non-quotable pick must not silently select an older ticket. A
      // purely local comparison neither creates nor replaces a candidate.
      if (!current || tickets || memory || ticket || reference) implicit.length = 0
      continue
    }
    const plan = reference.plan
    const key = ticket && reference.candidate && plan && validPlan(plan, 1)
      ? plan.set_id + '/' + plan.ticket_ids[0] + '/' : undefined
    const parent = key && plan?.parent_revision ? revisions.get(key + plan.parent_revision) : undefined
    const source = sourceOf(turn, parent)
    if (key && plan) {
      // A paged-out ancestor could be an ordinary ticket or a constrained
      // solve. Never assume either until the user loads or reviews that group.
      if (hasEarlier && archived && plan.parent_revision && !source.conditions && (!parent || parent.reviewRequired)) {
        source.reviewRequired = true
      }
      revisions.set(key + plan.revision, source)
    }
    available.set(reference, source)
    implicit.push(reference)
  }
  return { available, implicit, previous }
}

const union = (a: readonly number[], b: readonly number[]) => [...new Set([...a, ...b])].sort((x, y) => x - y)
const conflict = '引用的选号条件与本次锁定或排除冲突，请调整条件或取消引用。'

// Carry only what was actually required for this reply. The other six balls
// fixed by a one-ball edit are enforced separately, not permanent locks.
export function inheritedDraft(current: Draft, source: Source, { reference, edit }: Follow): Draft | string {
  if (source.action === 'analyze') return current
  const old = source.draft
  const required = source.action === 'complete' ? old.pick : old.locked
  let { reds, blue } = required
  if (edit?.color === 'red' && reds.includes(edit.remove)) {
    reds = reds.filter(n => n !== edit.remove)
    if (edit.replace_with != null) reds = [...reds, edit.replace_with]
  }
  if (edit?.color === 'blue' && blue === edit.remove) blue = edit.replace_with ?? null
  if (blue != null && current.locked.blue != null && current.locked.blue !== blue) return conflict
  const locked = { reds: union(reds, current.locked.reds), blue: blue ?? current.locked.blue }
  const excluded = {
    reds: union(old.excluded.reds, current.excluded.reds),
    blues: union(old.excluded.blues, current.excluded.blues),
  }
  const draft = { ...current, pick: locked, locked, excluded }
  if (!validDraft(draft)) return conflict
  if (edit) return editProblem(reference.candidate, edit, draft) || draft
  return draft
}
