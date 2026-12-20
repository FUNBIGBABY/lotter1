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

it('出现漏项原文时保留费用次数和修改提示，不重复通用的核对说明', () => {
  const corrected = reviewPlan(message, { ...reply, requests: 2, repair_reason: 'evidence',
    workflow: { steps: [], need: 'conditions' } }, ctx, true)
  expect(corrected).toEqual({
    summary: '已请求 DeepSeek 2 次。纠错后仍有遗漏，未生成号码。请补齐每条要求的具体条件和数值。', gaps: originals,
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
  expect(reviewPlan(text, { ...ready, gaps: [originals[0]] }, ctx)).toBe(invalidPlan)
  expect(reviewPlan(message, { ...reply, status: 'unsupported' }, ctx)).toBe(invalidPlan)
  expect(reviewPlan(message, { ...reply, status: 'unsupported', gaps: [] }, ctx)).toContain('未生成号码')
  for (const bad of [{ evidence: originals }, { spec: ready.spec }, { workflow: ready.workflow }, { review: ready.review }]) {
    const result = reviewPlan(message, { ...reply, ...bad }, ctx)
    expect(result).toContain(invalidPlan)
    expect(result).not.toHaveProperty('gaps')
  }
})
