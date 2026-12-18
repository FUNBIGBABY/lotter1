import { expect, it } from 'vitest'
import { createHistory } from '../domain/picker'
import { parsePlanChange } from '../domain/planChange'
import { recallPlans } from '../domain/planRecall'
import type { Turn } from './AssistantChat'
import { planRecords } from './PlanReview'
import { batchDelta, resolveChange, temporaryChange } from './batchVersions'

const draft = createHistory().present
const issue = '2026146'
const tickets = [1, 2, 3].map(blue => ({ reds: [1, 3, 5, 8, 16, 32], blue }))
const root: Turn = {
  tickets, ticket: null, simulated: false, version: 0, range: '2026126 – 2026145',
  instruction: { action: 'ask', draft, count: 3, label: '生成三注' }, answer: '已生成三注。',
  plan: { set_id: crypto.randomUUID(), ticket_ids: tickets.map(() => crypto.randomUUID()),
    revision: 1, parent_revision: null },
}
it('临时偏好组移除后，保留原组号并按同一编号回看和修改', () => {
  const kept = { ...root, temporaryGroup: 2 }
  const records = planRecords([kept], issue, 1)
  expect(records[0].group).toBe(2)
  expect(recallPlans({ group: 1, field: 'ticket' }, records)).toMatchObject({ kind: 'notice' })
  expect(recallPlans({ group: 2, field: 'ticket' }, records)).toMatchObject({ kind: 'match' })
  expect(resolve([kept], '第一组第二注蓝球换一个')).toMatch(/未找到/)
  expect(preview([kept], '第二组第二注蓝球换一个').source).toBe(kept)
})
const resolve = (turns: Turn[], text: string, clicked?: Turn) =>
  resolveChange(planRecords(turns, issue, 1), parsePlanChange(text)!, draft, issue, 1, clicked)
function preview(turns: Turn[], text: string, clicked?: Turn) {
  const p = resolve(turns, text, clicked)
  if (typeof p === 'string') throw new Error(p)
  return p
}

it('分支修改保留同组所有票号，撤销回到直接父版，对比不改变版本', () => {
  const edit = preview([root], '只改第二注蓝球为 09，其他别动')
  expect(batchDelta(edit)).toEqual({ position: 2, edit: { color: 'blue', remove: 2, replace_with: 9 } })
  const second = temporaryChange(edit)
  const branch = preview([root, second], '第一组第一版第三注红球08换成12')
  expect(batchDelta(branch)).toEqual({ position: 3, edit: { color: 'red', remove: 8, replace_with: 12 } })
  const third = temporaryChange(branch)
  expect(third.plan).toEqual({ ...root.plan, revision: 3, parent_revision: 1 })
  const history = [root, second, third]
  expect(preview(history, '再对比')).toMatchObject({ source: root, target: third })
  expect(preview(history, '对比第二版和第三版')).toMatchObject({ source: second, target: third })
  const undo = temporaryChange(preview(history, '撤销'))
  expect(undo.tickets).toEqual(root.tickets)
  expect(undo.plan).toEqual({ ...root.plan, revision: 4, parent_revision: 3 })
  expect(temporaryChange(preview(history, '恢复到第二版')).tickets).toEqual(second.tickets)
  expect(temporaryChange(preview(history, '撤销', second)).plan).toMatchObject({ revision: 4, parent_revision: 2 })
  expect(root.tickets![1].blue).toBe(2)
})

it('不同组的相同号码不混淆，拒绝缺失版和来源变化', () => {
  const another = { ...root, plan: { ...root.plan!, set_id: crypto.randomUUID(),
    ticket_ids: tickets.map(() => crypto.randomUUID()) } }
  expect(preview([root, another], '第二注蓝球换一个').source).toBe(another)
  expect(preview([root, another], '第一组第二注蓝球换一个').source).toBe(root)
  expect(resolve([root], '第二注蓝球换一个', another)).toMatch(/未找到/)
  expect(resolve([root], '撤销')).toMatch(/没有/)
  expect(resolve([root], '对比第二版和第三版')).toMatch(/未找到/)
  expect(resolve([{ ...root, memory: '偏好' }], '第二注蓝球换一个')).toMatch(/偏好/)
})

it('过期组只能对比，无法改号或恢复，票序篡改整组拦截', () => {
  const older = { ...root, archived: { issue: '2026145', generation: 1, version: 1 } }
  const next = { ...older, plan: { ...root.plan!, revision: 2, parent_revision: 1 } }
  expect(resolve([older, next], '撤销')).toMatch(/只能查看/)
  expect(resolve([older], '第二注蓝球换一个')).toMatch(/只能查看/)
  expect(preview([older, next], '对比上一版')).toMatchObject({ source: older, target: next })
  next.plan.ticket_ids = [...next.plan.ticket_ids].reverse()
  expect(() => planRecords([older, next], issue, 1)).toThrow()
})
