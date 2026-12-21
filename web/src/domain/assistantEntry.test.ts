import { expect, it, vi } from 'vitest'
import { previewHistory } from '../data/preview'
import { assistantContext } from './assistantContext'
import { assistantEntry } from './assistantEntry'
import { routeAssistant, type AssistantContext } from './assistantIntent'
import { readRequest } from './assistantRequest'
import { invalidPlan, planProblem, reviewPlan } from './conditionPlan'
import type { SolveSpec } from './solveIntent'
import { trendAnswer } from './trendSummary'
import { trendStats } from './trendStats'
import { createHistory } from './picker'
import { parsePlanChange } from './planChange'
import { parseRecall } from './planRecall'
import { parseSpotlight } from './chartSpotlight'

vi.hoisted(() => vi.stubEnv('MODE', 'live'))

const all = previewHistory.map(row => ({ ...row, resultState: 'verified' as const }))
const tools = { previousCode: all.at(-1)!.code }
const ctx = { live: true, deepseek: true, tools, solver: tools, all, history: all.slice(-10), saved: [],
  draft: createHistory().present, ...assistantContext([], '2026142', 1) }
const cases = [
  '给我两注，每注三奇三偶。',
  '给我两注，两注都三奇三偶。',
  '给我两张，每张三奇三偶。',
  '三注蓝球原本都选04。想了想，只把中间那注换成13。三注红球都得带29。',
  '帮忙给我一注，红球固定05、19。刚才的19改为24，05照旧。蓝球排除05。',
  '把上次推荐的第二注蓝球换成13。',
  '只在本机处理，帮我选两注，每注三个奇数。',
  '只查最近20期红球08开过几次，别给我选号。',
  '来一注，锁定07，我还没想好红色还是蓝色。',
] as const

function decide(text: string, context: Partial<AssistantContext> = {}, options: Partial<Parameters<typeof assistantEntry>[0]> = {}, enabled = true) {
  return assistantEntry({ text, line: text, view: parseSpotlight(text) && '本机高亮',
    change: parsePlanChange(text, enabled), recall: parseRecall(text), planner: true, blocked: '', ...options },
  { ...ctx, ...context }, enabled)
}

it.each(cases.map((text, i) => [i + 1, text] as const))('AI25 R0%d', (id, text) => {
  const request = readRequest(text)
  const route = routeAssistant(text, ctx)
  const problem = planProblem(text)
  const decision = decide(text)
  expect(decision.route).toEqual(route)
  expect(decision.plannerProblem).toEqual(problem)
  if (id <= 3 || id === 7) {
    expect(request).toMatchObject({ count: 2, generate: true, localOnly: id === 7 })
    expect(decision.action).toBe('route')
    expect(route).toMatchObject({ kind: 'instruction', value: { label: text, localOnly: id === 7, solve: { spec: {
      count: 2, rules: [{ kind: 'odd', values: [3], target: 0, soft: false }],
    } } } })
  }
  if (id === 4 || id === 5) {
    expect(request.count).toBe(id === 4 ? 3 : 1)
    expect(decision).toMatchObject({ action: 'plan', plannerProblem: '' })
  }
  if (id === 6) {
    expect(decision.action).toBe('change')
    expect(parsePlanChange(text)).toEqual({ kind: 'edit', position: 2, color: 'blue', replacement: 13 })
  }
  if (id === 8) {
    expect(request.declined).toBe(true)
    expect(decision.action).toBe('route')
    if (route.kind !== 'lookup' || typeof route.value === 'string') throw Error('非本机统计')
    const rows = all.slice(-20)
    expect(route.value).toMatchObject({ kind: 'frequency', rows })
    expect(trendAnswer(route.value, trendStats(rows)!)).toContain('红球 08 开出 ' + rows.filter(d => d.reds.includes(8)).length + ' 次')
  }
  if (id === 9) expect(decision).toMatchObject({ action: 'notice', reason: 'needInput', notice: expect.stringContaining('球色') })
  if (id >= 6) expect(problem).toBeTruthy()
})

it.each(['来两注，第三注保留红球12。', '帮我配两注，避开08。', '做两注，蓝球不同，第一注保留红球06。'])(
  '保留原条件理解入口的澄清与核对 %s', text => {
    expect(decide(text).plannerProblem).toBe('')
  })

it.each(['给我两注，两注都三奇三偶', '给我两张，每张三奇三偶', '给我2份，二份均三偶三奇', '来3组，3组全都三奇三偶'])(
  '总数和每注要求分开处理 %s', text => {
    expect(decide(text)).toMatchObject({ action: 'route', route: { value: { solve: { spec: {
      count: text.includes('3组') ? 3 : 2, rules: [{ kind: 'odd', target: 0, values: [3], soft: false }],
    } } } } })
  })

it.each(['给我两注，三注都三奇三偶', '给我两注，另来两注三奇三偶', '给我三注，前两注都三奇三偶'])(
  '不同数量或仅部分注不能默认为整组 %s', text => {
    expect(decide(text).route.value).not.toHaveProperty('solve')
  })

it('有明确分组时可提请理解，不把有矛盾的数量交给模型', () => {
  expect(decide('来三注，前两注保留红球05，最后一注排除红球05，每注红球的奇偶请对半分，蓝球各不相同。').action).toBe('plan')
  expect(decide('给我两注，三注都三奇三偶').action).not.toBe('plan')
})

it.each(['禁止外发', '不要用 AI', '只在本机处理', '离线'])('所有入口尊重 %s', policy => {
  for (const text of [cases[3], cases[4], '来两注，按近18期看，红球每注奇数恰好占一半，蓝球别撞车。']) {
    const result = decide(text + policy)
    expect(result.action).not.toBe('plan')
    expect(result.plannerProblem).toContain('本机')
  }
})

it.each([cases[3] + '再沿用上次的红球。', cases[4] + '蓝球和之前一样。', cases[4].replace('刚才的19', '刚才的18'),
  cases[3] + '红球和第1组一样。', cases[4] + '蓝球参考第二组方案。',
  cases[3] + '红球沿用刚才推荐的方案。', cases[4].replace('05、19', '05、19、19'),
  '做一张，蓝球固定12，红球固定09和12。刚刚说的12换成15，09保留。蓝球排除09。',
  cases[4].replace('05照旧', '19照旧'), cases[3].replaceAll('三注', '两注'), cases[3].replace('中间那注', '那注'),
  '给我三注，蓝球先都定04。把上次推荐的第二注蓝球换成13。'])('历史或改口对象不明确时不外发 %s', text => {
  expect(decide(text).action).not.toBe('plan')
  expect(decide(text).plannerProblem).toBeTruthy()
})

it('预览和发送使用同一决定，独立改口优先，保留回看、图上查看、取消引用和版本管理', () => {
  const text = cases[3].replace('中间那注', '第二注')
  expect(parsePlanChange(text)).toHaveProperty('notice')
  expect(decide(text).action).toBe('plan')
  expect(decide('第一组第二版第二注蓝球是多少').action).toBe('recall')
  expect(decide('第二注蓝球在图上高亮').action).toBe('view')
  expect(decide('只给号码', {}, { line: '选一注', view: '仅看号码' }).action).toBe('view')
  expect(decide('撤销上次修改').action).toBe('change')
  expect(decide('换个蓝球', { selected: null }).route.value).toContain('取消引用')
  expect(decide(cases[5], { selected: null })).toMatchObject({ action: 'notice', notice: expect.stringContaining('取消引用') })
  const selected = { issue: '2026142', generation: 1, token: 'a'.repeat(64), answer: '候选',
    candidate: { reds: [1, 2, 3, 4, 5, 6], blue: 4 }, from_issue: all[0].code, to_issue: tools.previousCode }
  expect(decide(text, { selected })).toMatchObject({ action: 'notice', plannerProblem: expect.stringContaining('取消引用') })
})

it('缺少模型或额度时保留本机求解，复杂表达只提示可用操作', () => {
  for (const options of [{ planner: false }, { blocked: '剩余预算不足' }]) {
    expect(decide(cases[3], {}, options)).toMatchObject({ action: 'notice', reason: 'blocked', notice: expect.stringContaining('本机') })
    expect(decide(cases[0], {}, options).route.value).toHaveProperty('solve')
  }
})

it('区分语法缺口、明确无效和真正的待定项', () => {
  expect(decide('来两注，按近18期看，红球每注奇数恰好占一半，蓝球别撞车。')).toMatchObject({
    action: 'plan', route: { reason: 'unparsed' },
  })
  for (const text of ['给我六注，三奇三偶', '选两注，和值105到90', '选两注，三奇四偶', '选两注，第二注蓝球17']) {
    expect(decide(text)).toMatchObject({ action: 'notice', reason: 'blocked' })
  }
  for (const text of ['只查不要选号', '来一注，锁定09，球色还没决定']) {
    expect(decide(text)).toMatchObject({ action: 'notice', reason: 'needInput' })
  }
})

it('关闭开关恢复旧指令、授权与版本提示', () => {
  const old = (text: string) => decide(text, {}, {}, false)
  expect(old(cases[1]).route.value).toContain('1 至 5 注')
  expect(old(cases[2]).route.value).not.toHaveProperty('solve')
  for (const text of [cases[3], cases[4]]) expect(old(text)).toMatchObject({ action: 'route', plannerProblem: expect.stringContaining('改号') })
  expect(parsePlanChange(cases[5], false)?.notice).toBeTruthy()
})

type Rule = SolveSpec['rules'][number]
const ball = (kind: Rule['kind'], value: number, target = 0): Rule => ({ kind, values: [value], target, soft: false })
function review(message: string, count: number, rules: Rule[]) {
  return reviewPlan(message, {
    request_id: crypto.randomUUID(), status: 'ready', spec: { count, rules }, periods: null,
    workflow: { steps: ['solve', 'verify'], need: null }, evidence: rules.map(() => message),
    review: { complete: true, facts: rules.map(rule => ({ rule, quote: message })) },
  }, { ...ctx, previousCode: tools.previousCode, includeWorkflow: true, includeReview: true })
}

it('R04 即使引文覆盖整题也不能错位、漏项或擅自互异', () => {
  const blues = (ns: number[]) => ns.map((n, i) => ball('keep_blue', n, i + 1))
  const keep = blues([4, 13, 4])
  const red = ball('keep_red', 29)
  expect(review(cases[3], 3, [...keep, red])).toHaveProperty('instruction.solve')
  for (const bad of [[...blues([4, 4, 13]), red], keep, [keep[0], keep[2], red],
    [...keep, red, { ...ball('distinct_blue', 0), values: [] }]]) expect(review(cases[3], 3, bad)).toContain(invalidPlan)
})

it('R05 被替换的红球既不必选也不排除', () => {
  const rules = [ball('keep_red', 5), ball('keep_red', 24), ball('avoid_blue', 5)]
  expect(review(cases[4], 1, rules)).toHaveProperty('instruction.solve')
  for (const bad of [rules.slice(1), rules.slice(0, 2), [...rules, ball('keep_red', 19)], [...rules, ball('avoid_red', 19)]]) {
    expect(review(cases[4], 1, bad)).toContain(invalidPlan)
  }
})
