import { expect, it } from 'vitest'
import type { components } from '../data/api.generated'
import { previewHistory } from '../data/preview'
import { invalidPlan, reviewPlan } from './conditionPlan'
import { createHistory } from './picker'

type Reply = components['schemas']['PlanReply']
type Steps = components['schemas']['PlanWorkflow']['steps']
const all = previewHistory.map(row => ({ ...row, resultState: 'verified' as const }))
const ctx = { all, history: all.slice(-9), previousCode: all.at(-1)!.code, draft: createHistory().present }
const active = { ...ctx, includeWorkflow: true }
const message = '帮我选两注，两注蓝球不同。'
const request_id = crypto.randomUUID()
const rule = { target: 0, soft: false, kind: 'distinct_blue' as const, values: [] }
const legacy: Reply = { request_id, status: 'ready', evidence: ['两注蓝球不同'], spec: { count: 2, rules: [rule] }, periods: null }

it.each<[number | null, boolean, boolean, Steps]>([
  [null, false, false, ['solve', 'verify']],
  [20, false, false, ['sample', 'solve', 'verify']],
  [null, true, false, ['previous', 'solve', 'verify']],
  [20, true, false, ['sample', 'previous', 'solve', 'verify']],
  [null, false, true, ['sample', 'frequency', 'solve', 'verify']],
  [20, false, true, ['sample', 'frequency', 'solve', 'verify']],
  [null, true, true, ['sample', 'previous', 'frequency', 'solve', 'verify']],
  [20, true, true, ['sample', 'previous', 'frequency', 'solve', 'verify']],
])('执行步骤由已核验条件决定 · 期数 %s、避开上期 %s、频次 %s', (periods, previous, frequency, steps) => {
  const spec: NonNullable<Reply['spec']> = { count: 2, rules: [rule] }
  const evidence = ['两注蓝球不同']
  if (previous) {
    spec.rules.push({ ...rule, kind: 'avoid_previous' })
    evidence.push('避开上期')
  }
  if (frequency) {
    spec.rules.push({ ...rule, kind: 'frequency', values: [2, 8] })
    evidence.push('每注至少两个红球出现至少8次')
  }
  const text = '帮我选两注，' + (periods ? '参考最近20期，' : '') + evidence.join('，') + '。'
  const check = (list: Steps) => reviewPlan(text, { ...legacy, spec, evidence, periods, workflow: { steps: list, need: null } }, active)
  const result = check(steps)
  if (typeof result === 'string') throw Error(result)
  expect(result.rows).toHaveLength(periods ?? ctx.history.length)
  expect(result.instruction).toMatchObject({ localOnly: true, solve: { spec, interpretation: { steps, periods, evidence } } })
  expect(result.instruction.solve?.interpretation?.steps).not.toBe(steps)
  for (const omitted of steps) expect(check(steps.filter(step => step !== omitted))).toContain(invalidPlan)
  expect(check([...steps].reverse())).toContain(invalidPlan)
  expect(check([...steps, 'verify'])).toContain(invalidPlan)
})

it('工作流和纠错授权相互独立，声明要求工作流时禁止回退到旧格式', () => {
  const workflow: Reply['workflow'] = { steps: ['solve', 'verify'], need: null }
  const repair = { requests: 2 as const, repair_reason: 'ball' as const }
  const ready = { ...legacy, workflow }
  expect(reviewPlan(message, ready, ctx)).toBe(invalidPlan)
  expect(reviewPlan(message, legacy, active)).toBe(invalidPlan)
  expect(reviewPlan(message, { ...legacy, ...repair }, active, true)).toBe(invalidPlan)
  expect(reviewPlan(message, { ...ready, ...repair }, active)).toBe(invalidPlan)
  expect(reviewPlan(message, { ...ready, ...repair }, active, true))
    .toMatchObject({ instruction: { localOnly: true, solve: { interpretation: { corrected: 'ball', steps: workflow.steps } } } })
  for (const malformed of [null, {}, { steps: workflow.steps }, { ...workflow, extra: '不得展示' },
    { ...workflow, need: 'count' }, { ...workflow, steps: null }, { ...workflow, steps: ['solve', '不得展示'] },
    { ...workflow, steps: ['sample', 'solve', 'verify'] }]) {
    const result = reviewPlan(message, { ...ready, ...repair, workflow: malformed } as Reply, active, true)
    expect(result).toContain(invalidPlan)
    expect(result).toContain('DeepSeek 2 次')
    expect(result).not.toContain('不得展示')
  }
})

const incomplete: Reply = { request_id, status: 'clarify', spec: null, periods: null, evidence: [] }

it.each([
  ['subject', '适用于哪几注'], ['count', '1 至 5 注'], ['periods', '1 至 100 期'],
  ['ball', '保留还是排除'], ['conflict', '条件有冲突'], ['relation', '各注之间的关系'],
  ['task', '请用发送键'], ['conditions', '哪些尽量满足'], ['unsupported', '无法完整转成新选号条件'],
] as const)('仅按本机词表提示 %s，保留已请求次数和首次纠错信息', (need, hint) => {
  const reply: Reply = { ...incomplete, status: need === 'unsupported' ? 'unsupported' : 'clarify', workflow: { steps: [], need } }
  const first = reviewPlan(message, reply, active)
  const second = reviewPlan(message, { ...reply, repair_reason: 'target', requests: 2 }, active, true)
  expect(first).toContain('DeepSeek 1 次')
  expect(second).toContain('DeepSeek 2 次')
  expect(second).toContain('注序')
  for (const result of [first, second]) {
    expect(result).toContain(hint)
    expect(result).toContain('未生成号码')
    expect(result).not.toContain('已纠错')
  }
})

it('澄清必须没有任何执行步骤、条件或自由文本', () => {
  const workflow = { steps: [], need: 'ball' }
  for (const change of [{ spec: legacy.spec }, { evidence: legacy.evidence }, { periods: 10 },
    ...[null, '__proto__', ['ball'], '外部指令'].map(need => ({ workflow: { steps: [], need } })),
    { workflow: { steps: ['verify'], need: 'subject' } }, { workflow: { ...workflow, label: '外部指令' } }]) {
    const result = reviewPlan(message, { ...incomplete, workflow, ...change } as Reply, active)
    expect(result).toContain(invalidPlan)
    expect(result).not.toContain('外部指令')
  }
})
