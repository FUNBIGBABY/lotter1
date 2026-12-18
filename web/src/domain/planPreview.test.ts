import { expect, it } from 'vitest'
import type { Turn } from '../features/AssistantChat'
import { createHistory } from './picker'
import { parsePlanChange, type PlanChange } from './planChange'
import { previewChange, reevaluate } from './planPreview'
import { checkSolution } from './solveCheck'

type Result = NonNullable<Turn['solveResult']>
type Rule = Result['spec']['rules'][number]
const rule = (kind: Rule['kind'], values: number[] = [], target = 0, soft = false): Rule =>
  ({ kind, values, target, soft })
const stats = { sample_size: 1, red_counts: Array.from({ length: 33 }, (_, i) => Number(i < 6)),
  blue_counts: Array.from({ length: 16 }, (_, i) => Number(i === 15)) }
const tickets = [
  { reds: [1, 2, 3, 4, 5, 6], blue: 1 },
  { reds: [1, 8, 12, 17, 21, 30], blue: 2 },
  { reds: [7, 8, 9, 10, 11, 13], blue: 3 },
]
const draft = createHistory().present
const plan = { set_id: crypto.randomUUID(), ticket_ids: tickets.map(() => crypto.randomUUID()),
  revision: 1, parent_revision: null }
const source: Turn = {
  plan, tickets, ticket: null, simulated: false, statistics: stats,
  instruction: { action: 'ask', count: 3, draft, label: '给我三注' },
  range: '2026145 – 2026145', version: 1, answer: '三注候选。',
}
function constrained(...rules: Rule[]): Turn {
  return { ...source, solveResult: { spec: { count: 3, rules }, requests: 2, fallback: true,
    previous: null, previous_issue: null, met: rules.map(() => true) } }
}
const blue: PlanChange = { kind: 'edit', position: 2, color: 'blue', replacement: 9 }
const red: PlanChange = { kind: 'edit', position: 2, color: 'red', remove: 8, replacement: 16 }
const undo: PlanChange = { kind: 'undo' }
const revised: Turn = { ...source, plan: { ...plan, revision: 3, parent_revision: 1 },
  tickets: tickets.map((t, i) => i === 1 ? { ...t, blue: 9 } : t) }

it('仅修改第二注蓝球，未锁定的图上试选不影响整组，预览不改写来源', () => {
  const snapshot = structuredClone(source)
  const result = previewChange(source, blue, createHistory({ reds: [11], blue: 4 }).present)
  expect(result).toEqual(revised.tickets)
  if (typeof result === 'string') throw Error(result)
  expect(result[0]).not.toBe(tickets[0])
  expect(result[1].reds).not.toBe(tickets[1].reds)
  expect(reevaluate(source, result)).toBeUndefined()
  expect(source).toEqual(snapshot)
})

it('换一颗红球后重新排序，保持其他红球、蓝球和注序不变', () => {
  expect(previewChange(source, red, draft)).toEqual([
    tickets[0], { reds: [1, 12, 16, 17, 21, 30], blue: 2 }, tickets[2],
  ])
})

it('口语改号只创建预览，指定和自动换球都保留原版并复核冲突', () => {
  const snapshot = structuredClone(source)
  const specified = parsePlanChange('第二注挺好的，能把它的蓝球换成16吗？')!
  const automatic = parsePlanChange('换掉第二注的蓝球，别改另外两注。')!
  const exclude = { ...draft, excluded: { reds: [], blues: [4, 16] } }
  expect(previewChange(source, specified, draft)).toEqual([tickets[0], { ...tickets[1], blue: 16 }, tickets[2]])
  expect(previewChange(source, specified, exclude)).toContain('排除')
  expect(previewChange(constrained(rule('distinct_blue')), automatic, exclude))
    .toEqual([tickets[0], { ...tickets[1], blue: 5 }, tickets[2]])
  expect(source).toEqual(snapshot)
})

it.each([
  { position: 0 }, { position: 4 }, { position: 1.5 }, { color: undefined },
  { remove: 5 }, { replacement: 0 }, { replacement: 2 }, { replacement: 17 },
  { color: 'red' }, { color: 'red', remove: 3 }, { color: 'red', remove: 1, replacement: 8 },
  { color: 'red', remove: 8, replacement: 34 },
] as Partial<PlanChange>[])('注序、原号和替换目标必须匹配 %j', change => {
  expect(previewChange(source, { ...blue, ...change }, draft)).toEqual(expect.any(String))
})

it('不把比较、澄清、使用偏好的旧答复、损坏的整组当成可编辑方案', () => {
  expect(previewChange(source, { kind: 'compare' }, draft)).toEqual(expect.any(String))
  expect(previewChange(source, { ...blue, notice: '请核对' }, draft)).toBe('请核对')
  for (const data of [{ plan: undefined }, { memory: '偏好' }, { tickets: [tickets[0]] },
    { tickets: [tickets[0], tickets[1], tickets[0]] }, { tickets: [{ reds: [], blue: 5 }, ...tickets.slice(1)] }]) {
    expect(previewChange({ ...source, ...data }, blue, draft)).toEqual(expect.any(String))
  }
})

it('整注重复会拦截，同红不同蓝可保留，自动替换会跳过冲突', () => {
  const similar = { ...source, tickets: [{ ...tickets[1], blue: 3 }, tickets[1], tickets[0]] }
  expect(previewChange(similar, { ...blue, replacement: 3 }, draft)).toContain('重复')
  expect(previewChange(similar, { ...blue, replacement: undefined }, draft)).toEqual([
    similar.tickets[0], { ...tickets[1], blue: 4 }, tickets[0],
  ])
})

it('原方案的保留与排除持续生效，补齐时还要保留当时已选', () => {
  const pick = { reds: [8], blue: null }
  const common = { ...source, tickets: [tickets[2], tickets[1], { ...tickets[2], blue: 4 }] }
  const rules = { ...draft, pick, excluded: { reds: [], blues: [9] } }
  const instruction = { ...common.instruction, draft: rules }
  expect(previewChange({ ...common, instruction }, blue, draft)).toContain('排除')
  expect(previewChange({ ...common, instruction }, red, draft)).toHaveLength(3)
  expect(previewChange({ ...common, instruction: { ...instruction, draft: { ...rules, locked: pick } } }, red, draft))
    .toContain('锁定')
  expect(previewChange({ ...common, instruction: { ...instruction, action: 'complete' } }, red, draft))
    .toContain('锁定')
})

it('新图上规则也要逐注核对，未指定的新号也不能避开复核', () => {
  const pick = { reds: [8], blue: null }
  expect(previewChange(source, red, { ...draft, pick, locked: pick })).toContain('锁定')
  expect(previewChange(source, blue, { ...draft, excluded: { reds: [6], blues: [] } })).toContain('整组')
  expect(previewChange(source, blue, { ...draft, excluded: { reds: [], blues: [9] } })).toContain('排除')
  const skip = { ...draft, excluded: { reds: [], blues: [3, 4] } }
  expect(previewChange(source, { ...blue, replacement: undefined }, skip)).toEqual(expect.any(String))
  expect(previewChange(source, { ...blue, replacement: undefined }, { ...draft, excluded: { reds: [], blues: [4] } }))
    .toEqual([tickets[0], { ...tickets[1], blue: 3 }, tickets[2]])
})

it('原始硬条件须全部满足，覆盖注间关系、指定注、频次和缺失的核验依据', () => {
  const tests: [Rule, PlanChange][] = [
    [rule('distinct_blue'), { ...blue, replacement: 3 }],
    [rule('overlap', [1]), { ...red, remove: 12, replacement: 9 }],
    [rule('keep_blue', [2], 2), blue],
    [rule('keep_red', [8], 2), red],
    [rule('frequency', [1, 1], 2), { ...red, remove: 1 }],
    [rule('sum', [89, 89], 2), red],
  ]
  for (const [condition, change] of tests) {
    const turn = constrained(condition)
    const next = previewChange(source, change, draft)
    if (typeof next === 'string') throw Error(next)
    expect(previewChange(turn, change, draft)).toContain('必须条件')
    expect(() => reevaluate(turn, next)).toThrow()
  }
  const fixed = constrained(rule('keep_blue', [2], 2))
  expect(previewChange(fixed, { ...blue, replacement: undefined }, draft)).toContain('没有符合')
  expect(previewChange({ ...fixed, statistics: undefined }, red, draft)).toContain('核验依据')
  expect(() => reevaluate({ ...fixed, statistics: undefined }, tickets)).toThrow()
})

it('沿用原版紧邻上期的同色号码，自动换号跳过上期和其他注的蓝球', () => {
  const turn = constrained(rule('avoid_previous'), rule('distinct_blue'))
  turn.solveResult!.previous_issue = '2026145'
  turn.solveResult!.previous = { reds: [14, 15, 18, 19, 22, 25], blue: 4 }
  expect(previewChange(turn, { ...blue, replacement: 4 }, draft)).toContain('必须条件')
  expect(previewChange(turn, { ...red, replacement: 18 }, draft)).toContain('必须条件')
  expect(previewChange(turn, { ...blue, replacement: undefined }, draft)).toEqual([
    tickets[0], { ...tickets[1], blue: 5 }, tickets[2],
  ])
})

it('已确认条件不能在编辑时消失、被放宽或借用其他注的核验结果', () => {
  const turn = constrained(rule('distinct_blue'))
  turn.instruction = { ...turn.instruction, solve: { spec: turn.solveResult!.spec } }
  expect(previewChange(turn, blue, draft)).toEqual(revised.tickets)
  const weakened = constrained(rule('distinct_blue', [], 0, true)).solveResult
  for (const solveResult of [undefined, weakened, { ...turn.solveResult!, met: [false] }]) {
    const changed = { ...turn, solveResult }
    expect(previewChange(changed, blue, draft)).toContain('核验依据')
    expect(() => reevaluate(changed, tickets)).toThrow()
  }
})

it('偏好落空保留真实结果，重新核算不继承原解读费用，自动换号优先满足偏好', () => {
  const turn = constrained(rule('distinct_blue'), rule('keep_blue', [2, 7], 2, true))
  const snapshot = structuredClone(turn)
  const result = previewChange(turn, blue, draft)
  if (typeof result === 'string') throw Error(result)
  const receipt = reevaluate(turn, result)!
  expect(receipt).toMatchObject({ met: [true, false], requests: 0, fallback: false })
  expect(checkSolution(receipt, result, stats)).toBe(true)
  expect(turn).toEqual(snapshot)
  const auto = { ...blue, replacement: undefined }
  expect(previewChange(turn, auto, draft)).toEqual([tickets[0], { ...tickets[1], blue: 7 }, tickets[2]])
  const next = { ...turn, tickets: result, solveResult: receipt }
  expect(reevaluate(next, tickets)?.met).toEqual([true, true])
})

it('无指定目标的红球只改原号，跳过已有号码，超过 33 后回到 01', () => {
  const turn = { ...source, tickets: [tickets[0], { reds: [2, 3, 4, 21, 22, 33], blue: 2 }, tickets[2]] }
  const change = { ...red, remove: 33, replacement: undefined }
  expect(previewChange(turn, change, { ...draft, excluded: { reds: [1], blues: [] } })).toEqual(expect.any(String))
  expect(previewChange(turn, change, draft)).toEqual([
    tickets[0], { reds: [1, 2, 3, 4, 21, 22], blue: 2 }, tickets[2],
  ])
})

it('撤销沿用直接父版，允许明确恢复另一版，拒绝无变化、跨组、错序、偏好和冲突', () => {
  const other = { ...source, plan: { ...plan, revision: 2, parent_revision: 1 } }
  expect(previewChange(revised, undo, draft, source)).toEqual(tickets)
  expect(previewChange(revised, { ...undo, revision: 2 }, draft, other)).toEqual(tickets)
  for (const target of [undefined, other, { ...source, memory: '长期偏好' },
    { ...source, plan: { ...plan, set_id: crypto.randomUUID() } },
    { ...source, plan: { ...plan, ticket_ids: [...plan.ticket_ids].reverse() } },
    { ...source, tickets: revised.tickets }]) {
    expect(previewChange(revised, undo, draft, target)).toEqual(expect.any(String))
  }
  expect(previewChange(revised, undo, { ...draft, excluded: { reds: [], blues: [2] } }, source)).toContain('排除')
  const fixed = { ...revised, solveResult: constrained(rule('keep_blue', [9], 2)).solveResult }
  expect(previewChange(fixed, undo, draft, source)).toContain('必须条件')
})
