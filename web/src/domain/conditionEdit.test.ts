import { expect, it } from 'vitest'
import type { Turn } from '../features/AssistantChat'
import { planRecords } from '../features/PlanReview'
import { assistantContext, conditionSource, editEvidence, inheritedDraft, type Source } from './assistantContext'
import type { Follow, Reference } from './assistantFollow'
import { routeAssistant } from './assistantIntent'
import { constrainEdit } from './conditionEdit'
import { createHistory } from './picker'
import type { SolveSpec } from './solveIntent'

type Rule = SolveSpec['rules'][number]
const rule = (kind: Rule['kind'], values: number[], soft = false): Rule => ({ kind, values, soft, target: 0 })
const draft = createHistory().present
const issue = '2026146'
const ticket = { reds: [1, 6, 13, 18, 25, 32], blue: 4 }
const previous = { reds: [2, 4, 7, 12, 19, 21], blue: 16 }
const statistics = { sample_size: 1,
  red_counts: Array.from({ length: 33 }, (_, i) => Number([1, 4, 6, 13, 17, 23].includes(i + 1))),
  blue_counts: Array.from({ length: 16 }, (_, i) => Number(i === 7)) }
const plan = { set_id: crypto.randomUUID(), revision: 1, parent_revision: null, ticket_ids: [crypto.randomUUID()] }
const reference: Reference = { issue, generation: 1, from_issue: '2026100', to_issue: '2026100',
  candidate: ticket, answer: '条件选号', token: 'a'.repeat(64), plan }
const instruction = { action: 'ask' as const, draft, label: '测试问句' }
const turn = { instruction, ticket, reference, statistics,
  solveResult: { previous, spec: { count: 1, rules: [rule('frequency', [3, 1]), rule('avoid_previous', [])] } } }
const source = conditionSource(turn)
const red = (remove: number, replace_with?: number): Follow => ({ reference, edit: { color: 'red', remove, replace_with } })
const blue = (replace_with?: number): Follow => ({ reference, edit: { color: 'blue', remove: 4, replace_with } })
const withRules = (...rules: Rule[]): Source => ({ ...source, conditions: { count: 1, rules } })

it('普通改号和原注只读解释不增加限制，来源不保留问句', () => {
  const automatic = blue()
  const read = { reference }
  expect(constrainEdit(instruction, draft, automatic)).toBe(automatic)
  expect(constrainEdit(source, draft, read)).toBe(read)
  expect(source).toEqual({ action: 'ask', draft, conditions: turn.solveResult.spec, previous, statistics })
})

it('使用冻结的频次和紧邻上期核验换号，指定不合法目标不能用另一颗替代', () => {
  const snapshot = structuredClone(turn)
  expect(constrainEdit(source, draft, red(13, 15))).toContain('第 1 项')
  expect(constrainEdit(source, draft, red(25, 7))).toContain('第 2 项')
  expect(constrainEdit(source, draft, blue(16))).toContain('第 2 项')
  const exact = red(13, 17)
  expect(constrainEdit(source, draft, exact)).toBe(exact)
  expect(constrainEdit(source, draft, red(13))).toEqual(exact)
  expect(turn).toEqual(snapshot)
})

it('提交前路由先校验约束，自动改号向确认框提供明确唯一的替换号码', () => {
  const ctx = { ...assistantContext([turn], issue, 1), live: true, deepseek: true, draft,
    all: [], history: [], saved: [], tools: { previousCode: null } }
  expect(routeAssistant('把红球13换成15', ctx)).toMatchObject({
    kind: 'instruction', value: expect.stringContaining('第 1 项'),
  })
  expect(routeAssistant('换掉红球13', ctx)).toMatchObject({
    kind: 'instruction', value: { action: 'ask', follow: red(13, 17) },
  })
})

it('自动改号逐项满足硬条件，服从合并后的草稿，并优先保留更多软偏好', () => {
  const constraints = withRules(rule('odd', [3]), rule('sum', [90, 105]),
    rule('keep_red', [9], true), rule('keep_red', [11], true))
  const change = red(1)
  const nextDraft = inheritedDraft({ ...draft, excluded: { reds: [9], blues: [] } }, constraints, change)
  if (typeof nextDraft === 'string') throw Error(nextDraft)
  const chosen = constrainEdit(constraints, nextDraft, change)
  expect(chosen).toEqual(red(1, 11))
  if (typeof chosen !== 'string') expect(chosen.reference).toBe(reference)
  expect(change.edit?.replace_with).toBeUndefined()
  expect(constrainEdit(constraints, nextDraft, red(1, 9))).toContain('排除')
  expect(constrainEdit(constraints, nextDraft, red(1, 3))).toEqual(red(1, 3))
  expect(constrainEdit(constraints, nextDraft, red(1, 4))).toContain('第 1 项')
})

it('自动换蓝球绕回起点，无法满足必须条件或缺少原始依据时明确停止', () => {
  expect(constrainEdit(withRules(rule('keep_blue', [2, 4])), draft, blue())).toEqual(blue(2))
  expect(constrainEdit(withRules(rule('keep_red', [13])), draft, red(13))).toContain('没有符合')
  expect(constrainEdit({ ...source, statistics: undefined }, draft, red(13))).toContain('不完整')
  expect(constrainEdit({ ...source, previous: null }, draft, blue())).toContain('不完整')
})

it('同组分支从指定父版继承求解依据，当前草稿和引用仍属于各自版本', () => {
  const next = { ...ticket, blue: 8 }
  const newer = { ...reference, candidate: next, plan: { ...plan, revision: 2, parent_revision: 1 } }
  const changed = { ...draft, excluded: { reds: [17], blues: [10] } }
  const edit = { ticket: next, reference: newer, instruction: { ...instruction, draft: changed },
    statistics: { ...statistics, red_counts: statistics.red_counts.slice().reverse() } }
  const third = { ...edit, reference: { ...newer, plan: { ...plan, revision: 3, parent_revision: 2 } } }
  const branch = { ...edit, reference: { ...newer, plan: { ...plan, revision: 4, parent_revision: 1 } } }
  const context = assistantContext([{ ...turn, archived: { issue, generation: 1 } }, edit, third, branch], issue, 1)
  expect(context.available.get(reference)).toEqual(source)
  for (const ref of [newer, third.reference, branch.reference]) {
    const inherited = context.available.get(ref)!
    expect(inherited).toEqual({ ...source, draft: changed })
    expect(constrainEdit(inherited, changed, { ...red(13), reference: ref }))
      .toEqual({ ...red(13, 23), reference: ref })
  }
  const visible = new Map([[newer, context.available.get(newer)!]])
  expect(conditionSource(structuredClone(edit), visible)).toEqual({ ...source, draft: changed })
  expect(conditionSource(structuredClone(third), visible)).toEqual({ ...source, draft: changed })
  expect(conditionSource({ ...edit, reference: { ...newer, token: 'f'.repeat(64) } }, visible).conditions).toBeUndefined()
})

it('不跨会话、期号、数据版本、方案组、注号或不可引用的来源继承条件', () => {
  const child = { ticket, instruction, reference: { ...reference, plan: { ...plan, revision: 2, parent_revision: 1 } } }
  const other = (identity: typeof plan) => ({ ...turn, reference: { ...reference, plan: identity } })
  for (const thread of [
    [child],
    [{ ...turn, archived: { issue: '2026145', generation: 1 } }, child],
    [{ ...turn, reference: { ...reference, generation: 2 } }, child],
    [{ ...turn, memory: '偏好' }, child],
    [other({ ...plan, set_id: crypto.randomUUID() }), child],
    [other({ ...plan, ticket_ids: [crypto.randomUUID()] }), child],
  ]) {
    const result = assistantContext(thread, issue, 1)
    expect(result.available.get(child.reference)).toEqual({ action: 'ask', draft })
    expect(conditionSource(structuredClone(child), result.available).conditions).toBeUndefined()
  }
  const current = assistantContext([turn], issue, 1)
  const stale = { ...child, archived: { issue, generation: 2 } }
  expect(conditionSource(stale, current.available).conditions).toBeUndefined()
  expect(conditionSource(child, assistantContext([], issue, 1).available).conditions).toBeUndefined()
})

it('跨页回看仅带回原核验依据，在看不到父版时仍能检查下一次换号', () => {
  const original: Turn = { ...turn, plan, simulated: false, range: '2026100 – 2026100',
    answer: '本机生成', version: 1, solveResult: { ...turn.solveResult, previous_issue: '2026145',
      requests: 0, fallback: false, met: [true, true] } }
  const next = { ...ticket, blue: 9 }
  const revisedPlan = { ...plan, revision: 2, parent_revision: 1 }
  const revised: Turn = { ...original, solveResult: undefined, version: 2, ticket: next, plan: revisedPlan,
    reference: { ...reference, candidate: next, plan: revisedPlan, token: 'c'.repeat(64) } }
  const recalled = planRecords([original, revised], issue, 1)[1].turn
  expect(recalled.conditionEvidence).toEqual({
    conditions: turn.solveResult.spec, statistics, previous,
  })
  expect(revised).not.toHaveProperty('conditionEvidence')
  expect(planRecords([original, revised], issue, 2)[1].turn.conditionEvidence).toBeUndefined()
  const carried = conditionSource(recalled, new Map())
  expect(carried).toEqual(source)
  const lastPlan = { ...plan, revision: 3, parent_revision: 2 }
  const last = { ...revised, plan: lastPlan, conditionEvidence: editEvidence(carried), version: 3,
    reference: { ...reference, plan: lastPlan, token: 'd'.repeat(64) }, ticket }
  const latest = assistantContext([last], issue, 1).available.get(last.reference)!
  expect(constrainEdit(latest, draft, { ...red(13, 15), reference: last.reference })).toContain('第 1 项')
})

it('分页只保护原条件未知的历史改号链，完整普通会话和已有核验依据均可继续', () => {
  const archived = { issue, generation: 1 }
  const second = { ticket, instruction, archived,
    reference: { ...reference, plan: { ...plan, revision: 2, parent_revision: 1 } } }
  const third = { ...second, reference: { ...reference, plan: { ...plan, revision: 3, parent_revision: 2 } } }
  const thread = assistantContext([second, third], issue, 1, true)
  expect(thread.available.get(second.reference)?.reviewRequired).toBe(true)
  expect(thread.available.get(third.reference)?.reviewRequired).toBe(true)
  const ctx = { ...thread, live: true, deepseek: true, draft,
    all: [], history: [], saved: [], tools: { previousCode: null } }
  for (const text of ['换个蓝球', '同样的要求，再来一注']) {
    expect(routeAssistant(text, ctx).value).toEqual(expect.stringContaining('以这版继续'))
  }
  expect(routeAssistant('为什么这么选？', ctx).value).toMatchObject({ tool: { task: 'explain_ticket' } })
  const ordinary = { ticket, instruction, reference, archived }
  for (const resolved of [
    assistantContext([ordinary, second, third], issue, 1, true),
    assistantContext([turn, second, third], issue, 1, true),
    assistantContext([{ ...second, conditionEvidence: editEvidence(source) }, third], issue, 1, true),
    assistantContext([second, third], issue, 1),
  ]) {
    expect(resolved.available.get(second.reference)?.reviewRequired).toBeUndefined()
    expect(resolved.available.get(third.reference)?.reviewRequired).toBeUndefined()
  }
})
