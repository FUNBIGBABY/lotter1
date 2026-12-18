import type { Plan } from './planRecall'

const uuid = (s: unknown): s is string => typeof s === 'string' &&
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(s)

export function validPlan(value: Plan, size: number) {
  return value != null && Object.keys(value).length === 4 && uuid(value.set_id) &&
    Number.isSafeInteger(value.revision) && value.revision >= 1 &&
    (value.revision === 1 ? value.parent_revision === null :
      value.parent_revision != null && Number.isSafeInteger(value.parent_revision) &&
      value.parent_revision >= 1 && value.parent_revision < value.revision) &&
    Array.isArray(value.ticket_ids) && size > 0 && size <= 5 && value.ticket_ids.length === size &&
    value.ticket_ids.every(uuid) && new Set([...value.ticket_ids, value.set_id]).size === size + 1
}

export function samePlan(a: Plan, b: Plan) {
  return a.set_id === b.set_id && a.revision === b.revision && a.parent_revision === b.parent_revision &&
    a.ticket_ids.length === b.ticket_ids.length && a.ticket_ids.every((id, i) => id === b.ticket_ids[i])
}

// Don't assign new ordinals to a page which may begin with a later revision.
export function groupNumbers(turns: readonly { plan?: Plan; temporaryGroup?: number }[]) {
  const groups = new Map<string, number>()
  for (const { plan, temporaryGroup } of turns) {
    if (plan && !groups.has(plan.set_id)) groups.set(plan.set_id, temporaryGroup ?? groups.size + 1)
  }
  return groups
}
