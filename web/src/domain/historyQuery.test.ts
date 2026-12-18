import { expect, it } from 'vitest'
import type { Draw } from './draw'
import { historyRoute, type HistoryRequest } from './historyQuery'
import { periodComparison, type PeriodComparison } from './periodComparison'

const all: Draw[] = Array.from({ length: 100 }, (_, i) => ({
  code: String(2026001 + i), previousCode: i ? String(2026000 + i) : null,
  date: new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10),
  reds: [1, 2, 3, 4, 5, 6], blue: 7, resultState: 'verified',
}))
const visible = all.slice(-10)

function request(text: string, previous?: HistoryRequest | PeriodComparison, history = all) {
  const result = historyRoute(text, visible, history, previous)
  if (!result || typeof result === 'string') throw Error(result ?? '未识别历史解读')
  return result
}

it('单段按已核实开奖回溯，保留中间待核实和缺口，追问沿用分析范围', () => {
  const history = all.map(row => ({ ...row }))
  history[99].resultState = 'pending'
  history[95].resultState = 'review'
  history[92].gapBefore = true
  const first = request('请分析近20期红球08的遗漏', undefined, history)
  expect(first.query).toEqual({ metric: 'omission', color: 'red', number: 8, baseline: null })
  expect(first.rows).toEqual(history.slice(-22, -1))
  const blue = request('那蓝球呢？', first, history)
  expect(blue.query).toEqual({ ...first.query, color: 'blue', number: null })
  expect(blue.rows).toEqual(first.rows)
  const resize = request('那换成近三十期呢？', blue, history)
  expect(resize.rows).toEqual(history.slice(-32, -1))
  expect(request('那蓝球０５呢？', resize, history).query).toEqual({ ...blue.query, number: 5 })
  expect(request('再详细解释一下', resize, history)).toEqual(resize)
  expect(historyRoute('分析近100期重号', visible, history)).toContain('只有 98 期')
})

it('相邻两段和本机比较使用同一批期次，前段不足时不自动缩短', () => {
  const history = all.map(row => ({ ...row }))
  history[99].resultState = 'pending'
  history[80].gapBefore = true
  const red = request('请让 DeepSeek 解读最近20期和之前20期的红球频次变化', undefined, history)
  expect(red.query).toEqual({ metric: 'frequency', color: 'red', number: null,
    baseline: { from_issue: '2026061', to_issue: '2026080' } })
  expect(red.rows).toEqual(history.slice(-20))
  expect(red.baseline).toEqual(history.slice(-40, -20))
  const blue = request('那蓝球呢？', red, history)
  expect(blue.query).toEqual({ ...red.query, color: 'blue' })
  const longer = request('换成近30期呢？', blue, history)
  expect(longer.rows).toEqual(history.slice(-30))
  expect(longer.baseline).toEqual(history.slice(-60, -30))
  expect(historyRoute('改成近51期', visible, history, longer)).toContain('需要 102 期')
  expect(historyRoute('解读近1期和前1期的蓝球频次', visible, history)).toContain('没有已核实')
})

it('支持嵌套范围及中文数字，调整近段不重设较长基准', () => {
  const first = request('请分析最近十期和三十期的蓝球遗漏')
  expect(first.query).toMatchObject({ metric: 'omission', color: 'blue',
    baseline: { from_issue: '2026071', to_issue: '2026100' } })
  expect(first.rows).toEqual(all.slice(-10))
  expect(first.baseline).toEqual(all.slice(-30))
  expect(request('换成近二十期呢', first).query).toEqual(first.query)
  expect(historyRoute('换成近30期呢', visible, all, first)).toContain('不同')
})

it('本机比较及普通追问保持免费，明确要求 AI 解读才带入上一张对比卡', () => {
  const text = '最近20期和之前20期比，哪些红球升温？'
  const local = periodComparison(text, all)
  if (typeof local !== 'object') throw Error('没有生成免费比较')
  for (const line of [text, '那蓝球呢？', '换成近30期呢', '那蓝球08呢？']) {
    expect(historyRoute(line, visible, all, local)).toBeUndefined()
    expect(periodComparison(line, all, local)).toEqual(expect.any(Object))
  }
  const paid = request('让 AI 解读一下', local)
  expect(paid.query).toEqual({ metric: 'frequency', color: 'red', number: null,
    baseline: { from_issue: local.baseline.first, to_issue: local.baseline.last } })
  expect(paid.rows[0].code).toBe(local.recent.first)
  expect(historyRoute('最近20期蓝球频率', visible, all, paid)).toBeUndefined()
  expect(historyRoute('请本机分析近10期和前10期遗漏', visible, all, paid)).toBeUndefined()
})

it('从旧区间追问球色不将末期滚到最新一期，不能用普通概览代替形态对比', () => {
  const single = request('解读第2026080期至第2026089期的红球频次')
  expect(request('那蓝球呢？', single).rows).toEqual(single.rows)
  const paid = request('分析近10期和前20期的红球频次', undefined, all.slice(0, 83))
  const blue = request('那蓝球呢？', paid)
  expect(blue.rows).toEqual(paid.rows)
  expect(blue.baseline).toEqual(paid.baseline)
  expect(historyRoute('那蓝球呢', visible, all.slice(-30), paid)).toContain('重新指定两个范围')
  const local = periodComparison('近10期和前10期的和值和跨度', all)
  if (typeof local !== 'object') throw Error('没有生成形态比较')
  expect(historyRoute('让AI解读一下', visible, all, local)).toContain('形态统计')
})

it('逐期解读只接受一个范围内不超过五期且全核实的完整红蓝球', () => {
  const result = request('请让 AI 逐期解读近3期开奖明细')
  expect(result.query).toEqual({ metric: 'draws', color: 'both', number: null, baseline: null })
  expect(result.rows).toEqual(all.slice(-3))
  const history = all.map(row => ({ ...row }))
  history[98].resultState = 'review'
  expect(historyRoute('让AI逐期解读近3期', visible, history)).toContain('已核实')
  expect(historyRoute('让AI逐期解读近6期', visible, all)).toContain('5 期')
  expect(historyRoute('让AI逐期解读近3期红球', visible, all)).toContain('红蓝球')
  expect(historyRoute('AI逐期解读近2期和前2期', visible, all)).toContain('一个范围')
})

it('指明期号、图表范围或历史窗口分别取对应样本，缺口不能用来推断重号', () => {
  const query = request('请分析第2026080期至第2026089期的红球重号')
  expect(query.rows).toEqual(all.slice(79, 89))
  expect(query.query.metric).toBe('repeat')
  expect(request('请AI分析当前走势').rows).toBe(visible)
  expect(request('请分析近20期走势').query.metric).toBe('overview')
  expect(request('请分析近20期冷热、遗漏和重号').query.metric).toBe('overview')
  const history = all.map(row => ({ ...row, gapBefore: true }))
  expect(historyRoute('分析近2期蓝球重号', visible, history)).toContain('连续两期')
})

it.each([
  '分析最近20期红球34遗漏', '分析蓝球17的频次', '请AI分析近10期红球00', '请分析最近20期08的遗漏',
  '解读近10期蓝球01、03频率', '解读近10期红球01和蓝球02的频次', '分析近10期红球08的重号',
  '分析近0期重号', '解读近10期、近20期、近30期', '请分析近10期蓝球遗漏 https://example.org',
])('有歧义或无效输入在本机提示 %s', text => {
  expect(historyRoute(text, visible, all)).toEqual(expect.any(String))
})

it.each([
  '请根据最近20期中奖球预测最有可能的一注球', '分析开奖走势', '近10期连号分析', '把蓝球改为03', '生成两注',
  '分析当前走势', '请解读近30期的和值、跨度和重号', '请分析一下最近二十期，推荐号码', '解释这注为什么选蓝球08',
  '近20期帮我挑一注，别有连号', '按之前的思路再选一期', '双色球的奖级是怎么划分的？',
  '帮我解释什么是遗漏', '最近20期红球08开出几次', '最近三期的开奖明细', '统计近20期重号',
  '请用本机分析近期遗漏', '不要用AI解读近10期红球频率', '那蓝球呢', '换成近30期呢', '再详细解释一下',
])('免费查询及非历史工具场景沿用原路由 %s', text => {
  expect(historyRoute(text, visible, all)).toBeUndefined()
})
