import type { Instruction } from './assistantCommands'
import { editProblem, type Follow, type Reference } from './assistantFollow'
import { validDraft } from './book'
import type { Draft } from './picker'
import type { SolveSpec } from './solveIntent'
import type { Ticket } from './tickets'

type Source = Pick<Instruction, 'action' | 'draft'> & { conditions?: SolveSpec }
type Turn = {
  instruction: Source
  solveResult?: { spec: SolveSpec }
  reference?: Reference
  archived?: { issue: string; generation: number }
  ticket: Ticket | null
  tickets?: Ticket[]
  memory?: string
}

// Recompute on the current thread only. Index by the exact signed card, never
// by a matching set of balls. No prompt text or preference record is copied.
export function assistantContext(thread: readonly Turn[], issue: string, generation: number) {
  const available = new Map<Reference, Source>()
  const implicit: Reference[] = []
  let previous: Ticket | null = null
  for (const { archived, ticket, tickets, reference, instruction, memory, solveResult } of thread) {
    const current = !archived || (archived.issue === issue && archived.generation === generation)
    if (!current || tickets) previous = null
    else if (ticket) previous = ticket
    if (!current || tickets || memory || !reference || reference.issue !== issue || reference.generation !== generation) {
      // A non-quotable pick must not silently select an older ticket. A
      // purely local comparison neither creates nor replaces a candidate.
      if (!current || tickets || memory || ticket || reference) implicit.length = 0
      continue
    }
    available.set(reference, { action: instruction.action, draft: instruction.draft, conditions: solveResult?.spec })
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
