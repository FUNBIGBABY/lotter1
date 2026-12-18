import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { components } from '../data/api.generated'
import type { Draw } from '../domain/draw'
import { checkHistoryResult } from '../domain/historyCheck'
import { historyContext } from '../domain/historyContext'
import type { HistoryRequest } from '../domain/historyQuery'
import { HistoryEvidence, HistoryPreview } from './HistoryEvidence'

type Result = components['schemas']['HistoryResult']
const vector = (length: number, value: (ball: number) => number | null) =>
  Array.from({ length }, (_, i) => value(i + 1))
const first = [1, 2, 3, 4, 5, 6], second = [1, 2, 3, 4, 7, 8]
function draw(i: number, reds = second, blue = 8): Draw {
  return { code: String(2026100 + i), previousCode: String(2026099 + i), date: '2026-09-0' + i,
    resultState: 'verified', reds, blue }
}

// The second row was not published. The final two draws are both verified
// but the predecessor link is broken, so only the final row defines omissions.
const rows: Draw[] = [draw(1, first, 7), { ...draw(2), resultState: 'review', blue: null, reds: [] },
  draw(3), { ...draw(4), previousCode: null, gapBefore: true }]
const recent: Result['recent'] = {
  from_issue: '2026101', to_issue: '2026104', verified: 3, skipped: 1, gaps: 1, suffix: 1,
  red_counts: Array.from({ length: 33 }, (_, i) => i < 4 ? 3 : i < 6 ? 1 : i < 8 ? 2 : 0),
  blue_counts: Array.from({ length: 16 }, (_, i) => i === 6 ? 1 : i === 7 ? 2 : 0),
  red_omissions: vector(33, n => second.includes(n) ? 0 : 1), blue_omissions: vector(16, n => n === 8 ? 0 : 1),
  red_repeat: 0, blue_repeat: 0, comparable: 0, draws: [],
}
const result: Result = {
  query: { metric: 'omission', color: 'red', number: 5, baseline: null }, recent,
  baseline: null, boundary_gap: false, tools: ['get_statistics'], requests: 1, fallback: true,
}
const request: HistoryRequest = { rows, query: result.query }
it('普通历史只恢复同一期、同一开奖版本和同一份核实样本', () => {
  const snapshot = { issue: '2026105', generation: 7 }
  const turn = { historyResult: result, archived: { ...snapshot, version: 1 } }
  expect(historyContext(turn, snapshot, rows)).toEqual(request)
  expect(historyContext(turn, { ...snapshot, generation: 8 }, rows)).toBeUndefined()
  expect(historyContext(turn, { ...snapshot, issue: '2026106' }, rows)).toBeUndefined()
  expect(historyContext(turn, snapshot, [draw(1, first, 8), ...rows.slice(1)])).toBeUndefined()
})

const card = (props: Parameters<typeof HistoryEvidence>[0]) => renderToStaticMarkup(createElement(HistoryEvidence, props))
const preview = (r: HistoryRequest, mode: 'quick' | 'smart' | 'deep') =>
  renderToStaticMarkup(createElement(HistoryPreview, { request: r, mode }))

it('由核实期重算遗漏下限，末期未核实则未知，不跨断档计算重号', () => {
  expect(checkHistoryResult(result, request)).toBe(true)
  const html = card({ result, rows })
  for (const text of ['仅展示本机统计', 'DeepSeek 请求 1 次', '已核实 3 / 4 期', '跳过 1 期', '1 处断档', '红球 05',
    '遗漏至少 1 期', '查看逐期开奖']) expect(html).toContain(text)
  const pending = { ...draw(5), resultState: 'pending' as const, reds: [], blue: null }
  const current = { ...result, recent: { ...recent, skipped: 2, to_issue: pending.code, suffix: 0,
    red_omissions: vector(33, () => null), blue_omissions: vector(16, () => null) } }
  expect(checkHistoryResult(current, { ...request, rows: [...rows, pending] })).toBe(true)
  expect(card({ result: current })).toContain('末期未核实，遗漏未知')
})

it('复核原问题、历史版本和工具回执，归档只读且不拼接新版本明细', () => {
  expect(checkHistoryResult(result)).toBe(true)
  const incorrect = { ...result, query: { ...result.query, number: 6 } }
  expect(checkHistoryResult(incorrect, request)).toBe(false)
  const corrected = [draw(1, first, 8), ...rows.slice(1)]
  expect(checkHistoryResult(result, { ...request, rows: corrected })).toBe(false)
  expect(card({ result, rows: corrected })).not.toContain('查看逐期开奖')
  const archived = card({ result, rows, outdated: true })
  expect(archived).toContain('仅展示原答复')
  expect(archived).not.toContain('查看逐期开奖')
  for (const value of [
    { tools: [] }, { tools: ['get_draws'] }, { tools: ['get_statistics', 'get_statistics'] },
    { requests: 0 }, { requests: 3 }, { fallback: false }, { boundary_gap: true },
    { query: { ...result.query, color: 'both' } }, { query: { ...result.query, color: 'blue', number: 17 } },
    { query: { ...result.query, metric: 'repeat' } },
  ]) expect(checkHistoryResult({ ...result, ...value } as Result)).toBe(false)
  for (const variant of [
    { red_counts: recent.red_counts.slice(1) }, { blue_counts: recent.blue_counts.map(() => 0) },
    { from_issue: 'abc' }, { skipped: -1 }, { suffix: 2 }, { gaps: 4 }, { blue_repeat: 1 },
    { comparable: 3 }, { red_omissions: vector(33, () => 0) }, { blue_omissions: vector(16, () => null) },
    { draws: [{ code: '2026101', reds: first, blue: 7 }] },
  ]) expect(checkHistoryResult({ ...result, recent: { ...recent, ...variant } })).toBe(false)
})

function segment(list: Draw[], reds: number[], blue: number): Result['recent'] {
  return { from_issue: list[0].code, to_issue: list.at(-1)!.code, verified: list.length, skipped: 0,
    gaps: 0, suffix: list.length, comparable: list.length - 1, red_repeat: list.length - 1, blue_repeat: list.length - 1,
    red_counts: Array.from({ length: 33 }, (_, i) => reds.includes(i + 1) ? list.length : 0),
    blue_counts: Array.from({ length: 16 }, (_, i) => i + 1 === blue ? list.length : 0),
    red_omissions: vector(33, n => reds.includes(n) ? 0 : list.length),
    blue_omissions: vector(16, n => n === blue ? 0 : list.length), draws: [] }
}

it('双段展示并列升降、重号分母与交界断档，核对基准期次和蓝球重号', () => {
  const baseline = [draw(1, first, 7), draw(2, first, 7)]
  const rows = [{ ...draw(3), previousCode: null }, draw(4), draw(5)]
  const query: Result['query'] = { metric: 'overview', color: 'both', number: null,
    baseline: { from_issue: '2026101', to_issue: '2026102' } }
  const record: Result = { query, baseline: segment(baseline, first, 7), recent: segment(rows, second, 8),
    boundary_gap: true, tools: ['compare_periods'], requests: 2, fallback: false }
  const req = { query, baseline, rows }
  expect(checkHistoryResult(record, req)).toBe(true)
  const html = card({ result: record, rows, baseline })
  for (const text of ['07、08 并列升幅最大', '05、06 并列降幅最大', '上升 100 个百分点', '下降 100 个百分点',
    '两段交界处有断档', '有重号 1 / 1 对', '有重号 2 / 2 对', '查看逐期开奖 · 基准', '查看逐期开奖 · 近期']) {
    expect(html).toContain(text)
  }
  expect(checkHistoryResult({ ...record, boundary_gap: false }, req)).toBe(false)
  expect(checkHistoryResult({ ...record, baseline: null }, req)).toBe(false)
  expect(checkHistoryResult({ ...record, recent: { ...record.recent, blue_repeat: 1 } }, req)).toBe(false)
  expect(checkHistoryResult({ ...record, baseline: { ...record.baseline!, red_repeat: 0 } }, req)).toBe(false)
  expect(preview(req, 'smart')).toContain('不发送逐期开奖号码')
})

it('嵌套基准包含近期，按已核实期数计算百分点并区分持平', () => {
  const query: Result['query'] = { metric: 'frequency', color: 'red', number: 5,
    baseline: { from_issue: recent.from_issue, to_issue: recent.to_issue } }
  const last = [rows[3]]
  const record: Result = { ...result, recent: segment(last, second, 8), query, baseline: recent, tools: ['compare_periods'] }
  expect(checkHistoryResult(record, { query, rows: last, baseline: rows })).toBe(true)
  expect(checkHistoryResult({ ...record, boundary_gap: true })).toBe(false)
  const html = card({ result: record })
  expect(html).toContain('基准包含近期')
  expect(html).toContain('下降 33.33 个百分点')
  expect(card({ result: { ...record, query: { ...query, number: 1 } } })).toContain('持平')
})

it('零到三分之一与三分之二到全中精确并列，不因浮点误差改变排名', () => {
  const shared = [1, 2, 3, 4, 6, 7]
  const baseline = [draw(1), draw(2, shared), draw(3, shared)]
  const rows = [draw(4, first), draw(5, shared), draw(6, shared)]
  const query: Result['query'] = { metric: 'frequency', color: 'red', number: null,
    baseline: { from_issue: baseline[0].code, to_issue: baseline[2].code } }
  function sample(list: Draw[], counts: number[], omissions: number[]) {
    return { ...segment(list, shared, 8),
      red_counts: Array.from({ length: 33 }, (_, i) => counts[i] ?? 0),
      red_omissions: vector(33, n => omissions[n - 1] ?? 3) }
  }
  const record: Result = { ...result, query, tools: ['compare_periods'],
    baseline: sample(baseline, [3, 3, 3, 3, 0, 2, 3, 1], [0, 0, 0, 0, 3, 0, 0, 2]),
    recent: sample(rows, [3, 3, 3, 3, 1, 3, 2], [0, 0, 0, 0, 2, 0, 0]) }
  expect(checkHistoryResult(record, { query, rows, baseline })).toBe(true)
  const html = card({ result: record, rows, baseline })
  expect(html).toContain('05、06 并列升幅最大')
  expect(html).toContain('07、08 并列降幅最大')
  expect(html).toContain('上升 33.33 个百分点')
})

it('只有逐期查询可带明细，确认区分首步与回传，逐行核对号码且不展示越界数据', () => {
  const rows = [draw(1), draw(2)]
  const query: Result['query'] = { metric: 'draws', color: 'both', number: null, baseline: null }
  const draws = rows.map(({ code }) => ({ code, reds: second, blue: 8 }))
  const record: Result = { ...result, query, recent: { ...segment(rows, second, 8), draws }, tools: ['get_draws'] }
  const req = { query, rows }
  expect(checkHistoryResult(record, req)).toBe(true)
  expect(checkHistoryResult({ ...record, recent: { ...record.recent, draws: [] } })).toBe(false)
  expect(checkHistoryResult({ ...record, recent: { ...record.recent, draws: [...draws].reverse() } })).toBe(false)
  expect(checkHistoryResult({ ...record, recent: { ...record.recent, blue_repeat: 0 } })).toBe(false)
  expect(checkHistoryResult(record, { query, rows: [rows[0], draw(2, first)] })).toBe(false)
  expect(card({ result: record }).match(/class="ball blue"/g)).toHaveLength(2)
  expect(preview(req, 'quick')).toContain('查询结果只在本机展示')
  expect(preview(req, 'quick')).not.toContain('第二次请求')
  expect(preview(req, 'deep')).toContain('所选 2 期的期号与逐期开奖号码')
})
