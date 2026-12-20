import { expect, it } from 'vitest'
import type { components } from '../data/api.generated'
import { previewHistory } from '../data/preview'
import { invalidPlan, reviewPlan } from './conditionPlan'
import { createHistory } from './picker'

type Reply = components['schemas']['PlanReply']
const all = previewHistory.map(row => ({ ...row, resultState: 'verified' as const }))
const ctx = { all, history: all.slice(-10), previousCode: all.at(-1)!.code, draft: createHistory().present,
  includeWorkflow: true, includeReview: true, includeGaps: true }
const originals = ['红色得带 12', '蓝色要分开', '最好还能避开连号']
const message = '两注，' + originals.join('，')
const reply: Reply = { request_id: crypto.randomUUID(), status: 'clarify', periods: null, evidence: [], spec: null,
  workflow: { steps: [], need: 'ball' }, review: null, gaps: originals }

it.each([
  [false, undefined, undefined], [true, 1, null], [true, 1, 'evidence'], [true, 2, 'measure'],
] as const)('未核实的原话只在对话内显示，保留次数和澄清提示 · %s %s %s', (repair, requests, reason) => {
  const data = repair ? { ...reply, requests, repair_reason: reason } : reply
  const result = reviewPlan(message, data, ctx, repair)
  if (typeof result === 'string' || !('gaps' in result)) throw Error('未显示原话')
  expect(result.gaps).toEqual(originals)
  expect(result.gaps).not.toBe(originals)
  for (const quote of originals) expect(result.summary).not.toContain(quote)
  expect(result.summary).toContain('DeepSeek ' + (requests ?? 1) + ' 次')
  expect(result.summary).toContain('保留还是排除')
  expect(result.summary).toContain('未生成号码')
  expect(result.summary.includes('纠错后')).toBe(requests === 2)
  expect(result.summary.includes('首次未能核实')).toBe(!!reason)
  expect(result).not.toHaveProperty('instruction')
})

it('出现未核实的原文时保留费用次数和输入，不假定用户漏写了条件', () => {
  const corrected = reviewPlan(message, { ...reply, requests: 2, repair_reason: 'evidence',
    workflow: { steps: [], need: 'conditions' } }, ctx, true)
  expect(corrected).toEqual({
    summary: '已请求 DeepSeek 2 次。纠错后仍有条件未能核实，未生成号码。输入已保留。', gaps: originals,
  })
})

it('仅在开启工作流和原话核对后接受缺失片段，保留旧版响应格式', () => {
  const { gaps: _gaps, ...legacy } = reply
  const old = { ...ctx, includeGaps: false }
  expect(reviewPlan(message, reply, old)).toBe(invalidPlan)
  expect(reviewPlan(message, legacy, ctx)).toBe(invalidPlan)
  expect(reviewPlan(message, legacy, old)).toEqual(reviewPlan(message, { ...reply, gaps: [] }, ctx))
  for (const off of [{ includeWorkflow: false }, { includeReview: false }]) {
    expect(reviewPlan(message, reply, { ...ctx, ...off })).toBe(invalidPlan)
  }
})

it('缺失片段必须完整出自本次原话，最多三条，每条不超过 160 个 Unicode 字符', () => {
  const quote = '🔵'.repeat(160)
  const text = message + '，' + quote + '啊'
  const check = (gaps: unknown) => reviewPlan(text, { ...reply, gaps } as Reply, ctx)
  expect(check([quote])).toMatchObject({ gaps: [quote] })
  for (const bad of [null, undefined, {}, '蓝色', [12], [null], [{}], [''], [' '], Array(1),
    ['额外内容'], ['红色得带12'], [quote[0]], [quote + '啊'], ['蓝色', '蓝色'], [...originals, quote]]) {
    expect(check(bad)).toBe(invalidPlan)
  }
})

it('拒绝不可执行或就绪响应中的缺失片段，错误的澄清不显示任何原文', () => {
  const rule = { kind: 'keep_red' as const, values: [12], soft: false, target: 0 }
  const ready: Reply = { ...reply, status: 'ready', evidence: [originals[0]], spec: { count: 2, rules: [rule] },
    workflow: { steps: ['solve', 'verify'], need: null }, review: { complete: true, facts: [{ rule, quote: originals[0] }] } }
  const text = '两注，' + originals[0]
  const accepted = reviewPlan(text, { ...ready, gaps: [] }, ctx)
  expect(accepted).toMatchObject({ instruction: { localOnly: true } })
  expect(JSON.stringify(accepted)).not.toContain('"gaps"')
  const latest = { ...ctx, includeFailure: true }
  expect(reviewPlan(text, { ...ready, gaps: [], failure: null }, latest)).toEqual(accepted)
  expect(reviewPlan(text, { ...ready, gaps: [], failure: 'format' }, latest)).toBe(invalidPlan)
  expect(reviewPlan(text, { ...ready, gaps: [originals[0]] }, ctx)).toBe(invalidPlan)
  expect(reviewPlan(message, { ...reply, status: 'unsupported' }, ctx)).toBe(invalidPlan)
  expect(reviewPlan(message, { ...reply, status: 'unsupported', gaps: [] }, ctx)).toContain('未生成号码')
  for (const bad of [{ evidence: originals }, { spec: ready.spec }, { workflow: ready.workflow }, { review: ready.review }]) {
    const result = reviewPlan(message, { ...reply, ...bad }, ctx)
    expect(result).toContain(invalidPlan)
    expect(result).not.toHaveProperty('gaps')
  }
})

const current = { ...ctx, includeFailure: true }
const stopped: Reply = { ...reply, workflow: { steps: [], need: 'conditions' }, gaps: [], failure: 'format' }

it.each([
  ['format', 1, 'schema', '条件格式有误'],
  ['format', 2, 'evidence', '条件格式有误'],
  ['verification', 2, 'schema', '未能核实 AI 整理的条件'],
  ['budget', 1, 'measure', '预算不足，未发起纠错'],
  ['limit', 1, 'target', '超过长度限制，未发起纠错'],
] as const)('内部失败 %s 按最终原因提示，保留实际次数 %s，不把首次失败归咎于用户', (failure, requests, reason, detail) => {
  const result = reviewPlan(message, { ...stopped, failure, requests, repair_reason: reason }, current, true)
  if (typeof result !== 'string') throw Error('错误进入了条件预览')
  expect(result).toContain('DeepSeek ' + requests + ' 次')
  expect(result).toContain(detail)
  expect(result).toContain('未生成号码。输入已保留')
  expect(result.includes('纠错后')).toBe(requests === 2)
  expect(result).not.toMatch(/请补齐|请写明|必须满足|已纠错/)
})

it.each([false, true])('核验失败仍只在对话内列出未核实的原话，纠错授权 %s', repair => {
  const problem: Reply = { ...stopped, failure: 'verification', gaps: originals,
    ...(repair && { requests: 2, repair_reason: 'evidence' }) }
  const result = reviewPlan(message, problem, current, repair)
  if (typeof result === 'string' || !('gaps' in result)) throw Error('未显示原话')
  expect(result.gaps).toEqual(originals)
  expect(result.gaps).not.toBe(originals)
  expect(result.summary).toContain(repair ? 'DeepSeek 2 次。纠错后仍有条件未能核实' : 'DeepSeek 1 次。未能核实')
  expect(result.summary).not.toMatch(/请补齐|有遗漏|首次/)
  for (const quote of originals) expect(result.summary).not.toContain(quote)
  expect(reviewPlan(message, { ...problem, gaps: ['意外内容'] }, current, repair)).toBe(invalidPlan)
})

it('局部纠错后仍需澄清时只引用最后待核实的原文，保留真正的澄清原因', () => {
  const result = reviewPlan(message, { ...reply, failure: null, repair_reason: 'measure', requests: 2,
    gaps: [originals[0]], workflow: { steps: [], need: 'subject' } }, current, true)
  if (typeof result === 'string' || !('gaps' in result)) throw Error('未显示原话')
  expect(result.gaps).toEqual([originals[0]])
  expect(result.summary).toContain('适用于哪几注')
  expect(result.summary).not.toMatch(/首次|形态|奇偶|已纠错|遗漏/)
  expect(result).not.toHaveProperty('instruction')
})

it('纠错回执不得引入额外操作，也不能用首次失败原因替代网页的最终检查', () => {
  const rule = { kind: 'keep_red' as const, values: [12], soft: false, target: 0 }
  const text = '两注，' + originals[0]
  const proposal: Reply = { ...reply, status: 'ready', requests: 2, repair_reason: 'measure',
    evidence: [originals[0]], spec: { count: 2, rules: [rule] }, failure: null, gaps: [],
    workflow: { steps: ['solve', 'verify'], need: null }, review: { complete: true, facts: [{ rule, quote: originals[0] }] } }
  const check = (change: object) => reviewPlan(text, { ...proposal, ...change }, current, true)
  expect(check({})).toMatchObject({ instruction: { localOnly: true } })
  for (const update of [{ tasks: [1] }, { edits: [] }, { requests: 3 }, { gaps: [originals[0]] }]) {
    expect(check(update)).toBe(invalidPlan)
  }
  const rejected = check({ workflow: { steps: ['sample', 'solve', 'verify'], need: null } })
  expect(rejected).toContain('DeepSeek 2 次')
  expect(rejected).toContain('本机执行计划与选号条件不一致。输入已保留。')
  expect(rejected).not.toMatch(/首次|形态|请补齐|已纠错/)
})

it('失败字段必须按请求出现，澄清原因和旧版回执保持独立', () => {
  expect(reviewPlan(message, reply, current)).toBe(invalidPlan)
  expect(reviewPlan(message, stopped, ctx)).toBe(invalidPlan)
  expect(reviewPlan(message, { ...reply, failure: null }, current)).toEqual(reviewPlan(message, reply, ctx))
  const { gaps: _gaps, ...other } = stopped
  expect(reviewPlan(message, other, { ...current, includeGaps: false })).toBe(invalidPlan)
  for (const failure of [undefined, {}, 'toString', '__proto__', '外部内容', ['format'], 1, 'limit', 'budget']) {
    expect(reviewPlan(message, { ...stopped, failure } as Reply, current)).toBe(invalidPlan)
  }
  for (const change of [{ status: 'unsupported' }, { evidence: originals }, { periods: 5 },
    { spec: { count: 1, rules: [] } }, { review: { facts: [], complete: false } }, { workflow: reply.workflow },
    { workflow: { need: 'conditions', steps: ['solve'] } }, { extra: '外部内容' }]) {
    const result = reviewPlan(message, { ...stopped, ...change } as Reply, current)
    expect(result).toContain(invalidPlan)
    expect(result).not.toContain('条件格式有误')
    expect(result).not.toHaveProperty('gaps')
  }
  for (const failure of ['budget', 'limit'] as const) {
    expect(reviewPlan(message, { ...stopped, failure, repair_reason: 'target', requests: 2 }, current, true))
      .toBe(invalidPlan)
  }
})
