import { expect, it } from 'vitest'
import { previewHistory } from '../data/preview'
import type { components } from '../data/api.generated'
import { invalidPlan, planProblem, reviewPlan } from './conditionPlan'
import { createHistory } from './picker'
import type { Draw } from './draw'
it.each(['份', '组', '单', '个方案'])('部分解析到球号时不能推断作用域，逐项保留各份的相反要求 · %s', unit => {
  const mutuallyExclusive = ['第一' + unit + '保留蓝球09', '第二' + unit + '排除蓝球09']
  const prompt = '来两注，' + mutuallyExclusive.join('，')
  const rules = [rule('keep_blue', [9], 1), rule('avoid_blue', [9], 2)]
  expect(reviewPlan(prompt, ready(rules, mutuallyExclusive, 2), ctx)).toMatchObject({
    instruction: { solve: { spec: { rules } } },
  })
  expect(reviewPlan(prompt, ready(rules.slice(0, 1), mutuallyExclusive.slice(0, 1), 2), ctx)).toBe(invalidPlan)
})

it('独立陈述的共同条件与只有回指的请求分开处理', () => {
  for (const n of [2, 3, 4]) {
    const prompt = n + '组按相同的条件，红色的大小各一半'
    expect(planProblem(prompt)).toBe('')
    expect(reviewPlan(prompt, ready([rule('small', [3])], ['大小各一半'], n), ctx))
      .toMatchObject({ instruction: { count: n } })
  }
  expect(planProblem('同样的条件，再选一注')).toBeTruthy()
})

type Reply = components['schemas']['PlanReply']
type Rule = components['schemas']['SolveRule']
const all = previewHistory.map(r => ({ ...r, resultState: 'verified' as const }))
const ctx = { all, history: all.slice(-9), previousCode: all.at(-1)!.code, draft: createHistory().present }
const rule = (kind: Rule['kind'], values: number[], target = 0, soft = false): Rule => ({ kind, target, values, soft })
function ready(rules: Rule[], evidence: string[], count = 1, periods: number | null = null): Reply {
  return { request_id: crypto.randomUUID(), status: 'ready', spec: { count, rules }, periods, evidence }
}
const message = '参照最近十七期，帮着凑两注，蓝球别撞车，第二注最好多放一个红球11'
const example = ready([rule('distinct_blue', []), rule('keep_red', [11], 2, true)],
  ['蓝球别撞车', '第二注最好多放一个红球11'], 2, 17)

it('口语不需要本机先完整读懂才能预览，求解端只能收到确认的条件', () => {
  const draft = createHistory({ reds: [3], blue: 5 }).present
  const result = reviewPlan(message, example, { ...ctx, draft })
  if (typeof result === 'string') throw Error(result)
  expect(result.rows).toEqual(all.slice(-17))
  expect(result.instruction).toEqual({ label: message, action: 'ask', count: 2, localOnly: true,
    draft: { ...draft, pick: draft.locked }, solve: { spec: example.spec, previous: undefined,
      interpretation: { evidence: example.evidence, periods: 17 } } })
})

it.each(['不要发送给模型，替我配三注', '只在本机做，别联网', '只分析走势', '不要生成号码',
  '把上一注的蓝球换成12', '同样的要求，再来一注', '我的生日是12月10日', 'https://example.invalid',
  '', ' ', '一'.repeat(2001)])('禁止外发、旧注编辑或不安全的原话会留在本机 %s', text => {
    expect(planProblem(text)).toBeTruthy()
    expect(typeof reviewPlan(text, example, ctx)).toBe('string')
  })

it.each(['clarify', 'unsupported'] as const)('无法完整转换时停止，不运行部分计划 %s', status => {
  const reply = { ...example, status, spec: null, periods: null, evidence: [] }
  expect(typeof reviewPlan(message, reply, ctx)).toBe('string')
  for (const injected of [{ spec: example.spec }, { periods: 17 }, { evidence: example.evidence }]) {
    expect(reviewPlan(message, { ...reply, ...injected }, ctx)).toBe(invalidPlan)
  }
})

it('拒绝多余字段、伪造依据、无效作用域、注数或样本悄然改变', () => {
  const spec = example.spec!
  for (const change of [
    { answer: '号码' }, { candidate: {} }, { status: 'pending' }, { periods: 1000 }, { periods: 10 },
    { periods: null }, { evidence: null }, { evidence: ['蓝球别撞车'] }, { evidence: ['重新改写', message] },
    { spec: null }, { spec: { ...spec, count: 3 } }, { spec: { ...spec, extra: true } },
    ...[{ target: 1 }, { soft: 1 }, { values: [2] }, { cmd: 'run' }, { kind: 'tool' }].map(bad =>
      ({ spec: { ...spec, rules: [{ ...spec.rules[0], ...bad }, spec.rules[1]] } })),
  ]) expect(reviewPlan(message, { ...example, ...change } as Reply, ctx), JSON.stringify(change)).toBe(invalidPlan)
})

it.each([1, 2, 3, 4, 5])('保留和排除可以拆成多条，漏号、切换球色或放宽条件会被拒绝 · %i 注', count => {
  const prompt = '我想配' + count + '注，保留红球08和17，排除蓝球06'
  const rules = [rule('keep_red', [8]), rule('keep_red', [17]), rule('avoid_blue', [6])]
  const reply = (rs: Rule[]) => ready(rs, rs.map(() => prompt), count)
  expect(reviewPlan(prompt, reply(rules), ctx)).toMatchObject({ rows: ctx.history })
  for (const bad of [rules.slice(1), [rules[0], rules[1], rule('avoid_red', [6])],
    [rules[0], rules[2], rule('keep_red', [17], 0, true)]]) {
    expect(reviewPlan(prompt, reply(bad), ctx)).toBe(invalidPlan)
  }
})

it('本机已经明确的形态条件必须完整对应，保留整组与单注的区别', () => {
  const prompt = '给我三注，每注三奇三偶，蓝球都不同'
  const good = [rule('odd', [3]), rule('distinct_blue', [])]
  const check = (rules: Rule[]) => reviewPlan(prompt, ready(rules, rules.map(() => prompt), 3), ctx)
  expect(check(good)).toMatchObject({ rows: ctx.history })
  for (const wrong of [rule('odd', [2]), rule('odd', [3], 1), rule('odd', [3], 0, true)]) {
    expect(check([wrong, good[1]])).toBe(invalidPlan)
  }
  expect(check(good.slice(0, 1))).toBe(invalidPlan)
})

it('按已核实样本取数，避开上期独立核对紧邻开奖，不能借更早的一期替代', () => {
  const prompt = '按近18期挑一注，避开上一期'
  const reply = ready([rule('avoid_previous', [])], ['避开上一期'], 1, 18)
  expect(reviewPlan(prompt, reply, ctx)).toMatchObject({ rows: all.slice(-18),
    instruction: { solve: { previous: all.at(-1) } } })
  const last: Draw = { ...all.at(-1)!, resultState: 'pending', reds: [], blue: null }
  expect(typeof reviewPlan(prompt, reply, { ...ctx, all: [...all.slice(0, -1), last] })).toBe('string')
  expect(typeof reviewPlan(prompt, reply, { ...ctx, previousCode: null })).toBe('string')
  expect(typeof reviewPlan(prompt, reply, { ...ctx, all: ctx.history })).toBe('string')
})
