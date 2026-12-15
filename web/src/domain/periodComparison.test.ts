import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { PeriodComparisonCard } from '../features/PeriodComparison'
import type { Draw } from './draw'
import { periodComparison, type PeriodComparison } from './periodComparison'

const all: Draw[] = Array.from({ length: 100 }, (_, i) => ({
  code: String(2026001 + i), previousCode: i ? String(2026000 + i) : null,
  date: new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10),
  reds: i < 90 ? [1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 8, 33], blue: i < 90 ? 8 : 5, resultState: 'verified',
}))

function compare(text: string, rows = all, previous?: PeriodComparison) {
  const result = periodComparison(text, rows, previous)
  if (!result || typeof result === 'string') throw new Error(result ?? 'not recognized')
  return result
}

it('相邻两段不重叠，按同色号码每期出现率计算百分点差值，精确保留并列', () => {
  const comparison = compare('对比近10期和前10期，哪些红球升温了')
  expect(comparison).toMatchObject({
    adjacent: true, boundaryGap: false, color: 'red',
    recent: { first: '2026091', last: '2026100', verified: 10, skipped: 0, gaps: 0 },
    baseline: { first: '2026081', last: '2026090', verified: 10, skipped: 0, gaps: 0 },
  })
  expect(comparison.red.slice(0, 2)).toEqual([
    { number: 8, recent: 10, baseline: 0, points: 100 },
    { number: 33, recent: 10, baseline: 0, points: 100 },
  ])
  expect(comparison.red.slice(-2).map(r => [r.number, r.points])).toEqual([[5, -100], [6, -100]])
  expect(comparison.blue.at(-1)).toEqual({ number: 8, recent: 0, baseline: 10, points: -100 })
  expect(compare('前十期和最近的 １０ 期红球对比')).toEqual(comparison)
  expect(compare('近20期和之前20期比较和值')).toMatchObject({
    shape: true, baseline: { summary: { averageSum: 21, averageSpan: 5 } },
    recent: { summary: { averageSum: 36, averageSpan: 18.5 } },
  })
  expect(compare('比较近5期和此前10期').baseline).toMatchObject({ first: '2026086', last: '2026095' })
})

it('近 10 和近 30 指两个末期相同的范围，长短不同不按原始次数比较', () => {
  const comparison = compare('近10期和近30期的蓝球有什么变化')
  expect(comparison).toMatchObject({ adjacent: false, color: 'blue',
    recent: { first: '2026091', last: '2026100', verified: 10 },
    baseline: { first: '2026071', last: '2026100', verified: 30 },
  })
  expect(comparison.blue[0]).toMatchObject({ number: 5, recent: 10, baseline: 10 })
  expect(comparison.blue[0].points).toBeCloseTo(66.6667)
  expect(comparison.red.find(r => r.number === 1)?.points).toBe(0)
  expect(compare('近三十期和最近十期蓝球对比')).toEqual(comparison)
  expect(compare('最近十期和三十期的蓝球有什么变化')).toEqual(comparison)
  expect(compare('比较最近10期与30期的3区分布').shape).toBe(true)
})

it('未核实记录和非法号码不参与分母，也不往前补期。两段交界缺口单独提示', () => {
  const rows = all.slice(-6).map(row => ({ ...row }))
  rows[0].resultState = 'pending'
  rows[2].gapBefore = true
  rows[3].previousCode = null
  rows[4].resultState = 'review'
  rows[5].blue = 17
  const comparison = compare('比较近三期和前三期红球', rows)
  expect(comparison).toMatchObject({
    boundaryGap: true,
    recent: { first: '2026098', verified: 1, skipped: 2, gaps: 0, summary: { comparableDraws: 0 } },
    baseline: { first: '2026095', verified: 2, skipped: 1, gaps: 1, summary: { comparableDraws: 0 } },
  })
  expect(comparison.red.every(r => !r.points)).toBe(true)
  rows[3].resultState = 'pending'
  expect(periodComparison('比较近三期和前三期红球', rows)).toContain('没有已核实')
})

it('保留当前对话中上一张对比卡片的范围和焦点，支持连续换色、指定球和调整范围', () => {
  const red = compare('对比近10期和前10期，哪些红球升温了')
  const blue = compare('那蓝球呢？', all, red)
  const ball = compare('红球０８呢', all, blue)
  const longer = compare('换成近二十期呢', all, ball)
  expect(blue.color).toBe('blue')
  expect(ball).toMatchObject({ color: 'red', number: 8 })
  expect(longer).toMatchObject({ color: 'red', number: 8, recent: { size: 20 }, baseline: { size: 20 } })
  expect(red.recent.size).toBe(10)
  expect(compare('那和值呢？', all, blue).shape).toBe(true)
  const nested = compare('近10期与近30期蓝球')
  expect(compare('改成近20期', all, nested)).toMatchObject({ recent: { size: 20 }, baseline: { size: 30 } })
  expect(periodComparison('换成近30期呢', all, nested)).toContain('不同')
  expect(periodComparison('蓝球17呢', all, red)).toContain('01–16')
})

it('对比卡标注样本方向、并列极值与单球频率', () => {
  const label = '对比近10期和前10期，哪些红球升温了'
  const comparison = compare(label)
  const html = renderToStaticMarkup(createElement(PeriodComparisonCard, { label, comparison }))
  expect(html).toContain('08、33 并列升幅最大')
  expect(html).toContain('05、06 并列降幅最大')
  expect(html).toContain('2026081 – 2026090')
  expect(html).toContain('不重叠')
  const ball = compare('蓝球08呢', all, comparison)
  const next = renderToStaticMarkup(createElement(PeriodComparisonCard, { label, comparison: ball }))
  expect(next).toContain('蓝球 08')
  expect(next).toContain('下降 100 个百分点')
  const nested = compare('近10期与近30期比较和值')
  expect(renderToStaticMarkup(createElement(PeriodComparisonCard, { label, comparison: nested })))
    .toContain('近 30 期包含近 10 期')
})

it('范围超限或顺序异常不降级为单范围', () => {
  expect(periodComparison('近30期与前20期比较', all.slice(-49))).toContain('仅可查 49 期')
  expect(periodComparison('近51期与前50期比较', all)).toContain('需要 101 期')
  expect(periodComparison('近1期和前1期', [all[0], all[0]])).toContain('顺序')
})

it.each([
  '近0期和前十期', '近1.5期和前10期', '近负三期和近10期', '近一百零一期和近10期', '前10期和前20期',
  '近10期和近十期', '近十期和近20期、近30期', '近十期和近20期红球00', '比较红球3.4近10期和前10期',
  '近10期前10期的蓝球17', '近10期和前10期红球08和蓝球07', '近10期和前10期08', '近10期和前10期查遗漏',
  '近10期和前10期的邮箱', '近10期和前10期分析 https://example.org', '近10期和前10期' + '问'.repeat(256),
  '根据近10期和前10期生成一注', '解释最近10期和近30期的变化',
])('多范围输入有误或混合指令给出本机提示 %#', text => {
  expect(periodComparison(text, all)).toEqual(expect.any(String))
})

it.each([
  '那蓝球呢', '红球08呢', '换成近20期呢', '请根据最近20期中奖球预测最有可能的一注球码',
  '近10期红球08开出了几次', '分析当前走势', '比较已存方案', '保留红球08，排除蓝球05', '近10期和去年比',
])('未激活双范围时不截获原有流程 %s', text => {
  expect(periodComparison(text, all)).toBeUndefined()
})

it('双范围追问也不会截获新的选号或独立问题', () => {
  const previous = compare('对比近10期和前10期，哪些红球升温了')
  for (const text of ['换个蓝球', '换成近20期，帮我选一注', '近10期蓝球频率', '红球08遗漏了几期']) {
    expect(periodComparison(text, all, previous)).toBeUndefined()
  }
})
