import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { components } from '../data/api.generated'
import type { Draw } from '../domain/draw'
import { checkSolution, ticketPairs } from '../domain/solveCheck'
import { SolveEvidence, SolvePreview } from './SolveEvidence'

type Api = components['schemas']
type Rule = Api['SolveRule']
type Result = Api['SolveResult']
const rule = (kind: Rule['kind'], values: number[], target = 0, soft = false): Rule =>
  ({ kind, values, target, soft })

const tickets = [
  { reds: [3, 8, 9, 23, 24, 28], blue: 1 },
  { reds: [6, 7, 8, 24, 25, 27], blue: 2 },
  { reds: [10, 11, 12, 19, 21, 32], blue: 3 },
  { reds: [4, 7, 18, 21, 23, 28], blue: 4 },
  { reds: [2, 10, 18, 21, 25, 27], blue: 5 },
]
const stats = {
  sample_size: 20, red_counts: Array.from({ length: 33 }, (_, i) => i < 7 ? 4 : i < 14 ? 5 : 3),
  blue_counts: Array.from({ length: 16 }, (_, i) => i < 4 ? 2 : 1),
}
const rules = [rule('odd', [3]), rule('sum', [95, 105]), rule('overlap', [2]), rule('distinct_blue', [])]
function solution(rules: Rule[], count = 5): Result {
  return { spec: { count, rules }, met: rules.map(() => true), requests: 0, fallback: false,
    previous: null, previous_issue: null }
}
const result = solution(rules)
const html = (value: Result) => renderToStaticMarkup(createElement(SolveEvidence, { result: value, tickets, stats }))

it('仅在对应预览行标出待核对的要求，保留逐条引文和生成后的核验内容', () => {
  const evidence = ['三奇三偶', '和值95到105', '最多重两个红球', '蓝球别重样']
  const focus = [true, false, false, true]
  const preview = (show: boolean[]) => renderToStaticMarkup(createElement(SolvePreview, {
    spec: result.spec, interpretation: { evidence }, focus: show,
  }))
  const lines = [...preview(focus).matchAll(/<li>(.*?)<\/li>/g)]
  expect(lines).toHaveLength(evidence.length)
  for (const [i, match] of lines.entries()) {
    expect(match[1].includes('data-testid="plan-focus">请重点核对')).toBe(focus[i])
    expect(match[1]).toContain('<small class="plan-source">原话「' + evidence[i] + '」</small>')
  }
  expect(preview(focus.map(() => false))).not.toContain('plan-focus')
  expect(html(result)).not.toContain('plan-focus')
})

it('五注三奇三偶、和值两端都算，十对红球全部核验并显示，蓝球各不相同', () => {
  expect(checkSolution(result, tickets, stats, { spec: structuredClone(result.spec) })).toBe(true)
  expect(checkSolution(result, tickets, stats)).toBe(true)
  const pairs = ticketPairs(tickets)
  expect(pairs.map(({ first, second }) => first + '-' + second)).toEqual([
    '1-2', '1-3', '1-4', '1-5', '2-3', '2-4', '2-5', '3-4', '3-5', '4-5',
  ])
  expect(pairs[0].reds).toEqual([8, 24])
  expect(pairs.at(-1)?.reds).toEqual([18, 21])
  const card = html(result)
  for (const summary of ['已核验 4 项条件', '本机免费', '第 1 注 · 95', '第 3 注 · 105',
    '共 10 对 · 最多重 2 个红球', '5 个不同蓝球', '查看全部 10 对红球交集', '2 个 · 18、21']) {
    expect(card).toContain(summary)
  }
  expect(card.match(/<th scope="row">/g)).toHaveLength(10)
  const preview = renderToStaticMarkup(createElement(SolvePreview, { spec: result.spec }))
  for (const text of ['本机求解 · 5 注', '每注 · 红球 3 奇 3 偶', '每注 · 和值 95–105',
    '整组 · 任意两注最多重 2 个红球', '整组 · 蓝球各不相同']) expect(preview).toContain(text)
})

it('任意一对超限就拒绝整组，包括首尾两注与最后两注', () => {
  for (const reds of [[4, 7, 12, 21, 23, 30], [3, 8, 9, 20, 24, 31]]) {
    const changed = [...tickets.slice(0, 4), { reds, blue: 5 }]
    expect(checkSolution(solution(rules.slice(0, 2)), changed, stats)).toBe(true)
    expect(checkSolution(result, changed, stats)).toBe(false)
  }
  const sameBlue = [...tickets.slice(0, 4), { ...tickets[4], blue: 1 }]
  expect(checkSolution(result, sameBlue, stats)).toBe(false)
  expect(checkSolution(solution(rules.slice(0, 3)), sameBlue, stats)).toBe(true)
  expect(checkSolution(solution([rules[0]], 2), [tickets[0], { ...tickets[0], blue: 2 }], stats)).toBe(true)
  expect(checkSolution(solution([rules[0]], 2), [tickets[0], tickets[0]], stats)).toBe(false)
})

it('逐注检查三区、大小、连号、跨度、蓝球奇偶、锁排与单号频次，不能借其他注凑数', () => {
  const item = solution([
    rule('zones', [3, 0, 3], 1), rule('small', [3], 1), rule('span', [25, 25], 1),
    rule('run', [2], 1), rule('run', [1], 4), rule('run', [3], 3),
    rule('keep_blue', [2, 4], 2), rule('keep_blue', [1, 2], 2), rule('blue_odd', [0], 2),
    rule('avoid_blue', [8, 10]), rule('keep_red', [10, 12], 3), rule('avoid_red', [7], 1),
    rule('frequency', [2, 5], 1),
  ])
  expect(checkSolution(item, tickets, stats)).toBe(true)
  expect(html(item)).toContain('第 1 注 · 红 08（5 次）、红 09（5 次）')
  for (const bad of [
    rule('zones', [3, 0, 3], 3), rule('small', [4], 1), rule('span', [19, 24], 1), rule('run', [2], 3),
    rule('blue_odd', [1], 2), rule('keep_blue', [1, 5], 2), rule('avoid_blue', [3]),
    rule('keep_red', [3, 4], 1), rule('avoid_red', [7]), rule('frequency', [2, 5]),
  ]) expect(checkSolution(solution([bad]), tickets, stats), bad.kind).toBe(false)
  const single = solution([rule('sum', [95, 95])], 1)
  expect(checkSolution(single, tickets.slice(0, 1), stats)).toBe(true)
})

it('不能把落空的软偏好说成已满足，也不能暗中把必须条件改为尽量', () => {
  const soft = rule('run', [1], 1, true)
  const item = solution([...rules, soft])
  expect(checkSolution(item, tickets, stats)).toBe(false)
  item.met[4] = false
  expect(checkSolution(item, tickets, stats)).toBe(true)
  expect(html(item)).toContain('有 1 项「尽量」条件未满足')
  expect(html(item)).toContain('第 1 注 · 最长 2 连')
  expect(checkSolution(item, tickets, stats, { spec: { count: 5, rules: [...rules, { ...soft, soft: false }] } })).toBe(false)
  expect(checkSolution(item, tickets, stats, { spec: result.spec })).toBe(false)
  expect(checkSolution({ ...item, spec: { count: 5, rules: [...rules, { ...soft, soft: false }] } }, tickets, stats)).toBe(false)
})

it('按球色避开上期，实时核实对应期号、号码与样本，归档使用原证据', () => {
  const previous = { reds: [1, 5, 13, 14, 15, 16], blue: 8 }
  const draw: Draw = { ...previous, code: '2026139', date: '2026-12-10', previousCode: '2026138', resultState: 'verified' }
  const item = { ...solution([rule('avoid_previous', [])]), previous, previous_issue: draw.code }
  expect(checkSolution(item, tickets, stats)).toBe(true)
  expect(checkSolution(item, tickets, stats, { spec: item.spec, previous: draw })).toBe(true)
  expect(html(item)).toContain('上期 2026139 · 红 01、05、13、14、15、16 · 蓝 08')
  for (const change of [{ resultState: 'review' as const }, { blue: 9 }, { code: '2026138' }]) {
    expect(checkSolution(item, tickets, stats, { spec: item.spec, previous: { ...draw, ...change } })).toBe(false)
  }
  expect(checkSolution(item, tickets, stats, { spec: item.spec })).toBe(false)
  expect(checkSolution({ ...item, previous: { ...previous, blue: 5 } }, tickets, stats)).toBe(false)
  expect(checkSolution({ ...item, previous: { ...previous, reds: [1, 3, 13, 14, 15, 16] } }, tickets, stats)).toBe(false)
  expect(checkSolution({ ...item, spec: solution([rules[0]]).spec }, tickets, stats)).toBe(false)
})

it('拒绝无效的注序、取值、球号、回执和统计，深度解读失败仍可保留已核验的号码', () => {
  for (const bad of [
    rule('overlap', [1], 1), rule('sum', [102, 95]), rule('zones', [3, 0, 4]),
    rule('keep_red', [8, 8]), rule('avoid_blue', [17]), rule('run', [0]), rule('frequency', [1, 0]),
    rule('odd', [3], 6), rule('unknown' as Rule['kind'], []),
  ]) expect(checkSolution(solution([{ ...bad, soft: true }]), tickets, stats)).toBe(false)
  for (const bad of [{ met: [] }, { requests: 3 }, { fallback: true }, { spec: { count: 5, rules: [] } }]) {
    expect(checkSolution({ ...result, ...bad }, tickets, stats)).toBe(false)
  }
  for (const reds of [[3, 8, 9, 23, 24, 34], [3, 8, 9, 23, 24, 24], [8, 3, 9, 23, 24, 28]]) {
    expect(checkSolution(result, [{ reds, blue: 1 }, ...tickets.slice(1)], stats)).toBe(false)
  }
  expect(checkSolution(result, tickets, { ...stats, red_counts: Array(33).fill(0) })).toBe(false)
  expect(checkSolution(result, tickets, { ...stats, blue_counts: stats.blue_counts.slice(0, 15) })).toBe(false)
  const backup = { ...result, requests: 2, fallback: true }
  expect(checkSolution(backup, tickets, stats)).toBe(true)
  expect(html(backup)).toContain('DeepSeek 请求 2 次')
  expect(html(backup)).toContain('仅展示本机核算')
})
