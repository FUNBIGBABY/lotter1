import { samePlan } from '../domain/planIdentity'
import type { PlanChange } from '../domain/planChange'
import type { Draft } from '../domain/picker'
import { previewChange, reevaluate } from '../domain/planPreview'
import { ticketKey, type Ticket } from '../domain/tickets'
import type { Turn } from './AssistantChat'
import type { planRecords } from './PlanReview'

type RecordItem = ReturnType<typeof planRecords>[number]
export type BatchPreview = {
  group: number
  source: Turn
  target?: Turn
  change: PlanChange
  tickets: Ticket[]
  latest: number
}

const unavailable = '未找到对应的多注方案，请核对当前会话、组号和版本。'
const restricted = '使用了偏好的方案仅供原卡查看，请重新生成一组不带偏好的方案。'

export function resolveChange(records: RecordItem[], change: PlanChange, current: Draft,
  issue: string, generation: number, clicked?: Turn): BatchPreview | string {
  if (change.notice) return change.notice
  const chosen = clicked
    ? records.find(r => clicked.plan && samePlan(r.plan, clicked.plan))
    : change.group == null ? records.at(-1) : records.filter(r => r.group === change.group).at(-1)
  if (!chosen || chosen.tickets.length < 2) return unavailable
  const group = records.filter(r => r.plan.set_id === chosen.plan.set_id)
  const latest = group.at(-1)!.plan.revision
  const at = (version: number | null) => group.find(r => r.plan.revision === version)
  const compare = change.kind === 'compare'
  // Only edits use a named revision as the base. A restore names the
  // destination, while the new child branches from the selected version.
  const base = change.kind === 'edit' && change.revision != null ? at(change.revision) : chosen
  if (!base || (clicked && base !== chosen)) return unavailable
  const target = change.kind === 'edit' ? undefined : at(change.revision ?? base.plan.parent_revision)
  if (change.kind !== 'edit' && !target) {
    return change.revision == null ? '这版没有修改前的版本。' : unavailable
  }
  const other = compare && change.other != null ? at(change.other) : base
  if (!other) return unavailable
  if ([base, target, other].some(r => r?.restricted)) return restricted
  if (compare && target) {
    if (target === other) return '这两个版本相同，请选择不同的版本。'
    return { source: target.turn, target: other.turn, tickets: other.tickets, group: base.group, change, latest }
  }
  if (base.issue !== issue || base.generation !== generation ||
      (target && (target.issue !== issue || target.generation !== generation))) {
    return '原期或开奖数据已更新，只能查看和对比旧版本。'
  }
  const tickets = previewChange(base.turn, change, current, target?.turn)
  if (typeof tickets === 'string') return tickets
  return { source: base.turn, target: target?.turn, tickets, group: base.group, change, latest }
}

export function sameBatch(left: Ticket[] | undefined, right: Ticket[]) {
  return left?.length === right.length && right.every((ticket, i) => ticketKey(ticket) === ticketKey(left[i]))
}

// Both temporary and ordinary confirmations carry exactly one concrete swap.
// If no number was specified the preview has already resolved it locally.
export function batchDelta({ source, tickets, change }: BatchPreview) {
  const position = change.position!
  const color = change.color!
  const old = source.tickets![position - 1], next = tickets[position - 1]
  const remove = color === 'blue' ? old.blue : old.reds.find(n => !next.reds.includes(n))!
  const replace_with = color === 'blue' ? next.blue : next.reds.find(n => !old.reds.includes(n))!
  return { position, edit: { color, remove, replace_with } }
}

export function newIdentity({ source, latest }: BatchPreview) {
  const plan = source.plan!
  return { ...plan, parent_revision: plan.revision, revision: latest + 1 }
}

export function temporaryChange(preview: BatchPreview): Turn {
  const { source, tickets, target } = preview
  const plan = newIdentity(preview)
  return {
    instruction: { action: source.instruction.action, count: tickets.length, draft: source.instruction.draft,
      label: target ? '恢复多注方案' : '修改指定注' },
    ticket: null, tickets, plan, temporaryGroup: preview.group, version: -1, statistics: source.statistics, range: source.range,
    bounds: source.bounds, solveResult: reevaluate(source, tickets), simulated: source.simulated,
    answer: target ? '已恢复第 ' + target.plan!.revision + ' 版的整组号码，原版本仍保留。'
      : '只修改了第 ' + preview.change.position + ' 注，其他号码未变。',
  }
}
