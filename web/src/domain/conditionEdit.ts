import type { Source } from './assistantContext'
import { editProblem, type Follow } from './assistantFollow'
import type { Draft } from './picker'
import { solutionOutcomes } from './solveCheck'

// Only make a specific edit proposal. The normal preview, consent and exact
// replacement validation still apply to this ticket and its signed parent.
export function constrainEdit(source: Source, draft: Draft, follow: Follow): Follow | string {
  const { conditions, statistics, previous } = source
  const { edit, reference } = follow
  if (!conditions || !edit) return follow
  const ticket = reference.candidate
  if (!ticket || conditions.count !== 1 || !statistics ||
      (!previous && conditions.rules.some(rule => rule.kind === 'avoid_previous'))) {
    return '原注的条件或核验依据不完整，请重新打开原方案。'
  }
  const problem = editProblem(ticket, edit, draft)
  if (problem) return problem

  // Same tie-break as the batch preview: walk forward from the old ball,
  // wrap once, and keep the first best match. Never substitute for a named ball.
  const { color, remove, replace_with: target } = edit
  const limit = color === 'red' ? 33 : 16
  let best: Follow | undefined
  let score = -1
  for (let step = 1; step < limit; step++) {
    const n = target ?? ((remove - 1 + step) % limit + 1)
    const change = { ...edit, replace_with: n }
    if (target == null && editProblem(ticket, change, draft)) continue
    const next = color === 'blue' ? { ...ticket, blue: n } :
      { reds: ticket.reds.map(ball => ball === remove ? n : ball).sort((a, b) => a - b), blue: ticket.blue }
    const met = solutionOutcomes(conditions, [next], previous ?? null, statistics)
    const failed = met.findIndex((ok, i) => !ok && !conditions.rules[i].soft)
    if (failed >= 0) {
      if (target != null) return '与原注第 ' + (failed + 1) + ' 项必须条件冲突，请查看逐项核验或换一个号码。'
      continue
    }
    if (target != null) return follow
    const count = met.filter(Boolean).length
    if (count > score) {
      best = { reference, edit: change }
      score = count
      if (score === met.length) break
    }
  }
  return best ?? '保留其余号码后没有符合原注全部必须条件的替换号码，请调整条件后重新选号。'
}
