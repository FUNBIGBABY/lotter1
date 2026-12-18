import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { ChartSpotlight } from '../domain/chartSpotlight'
import type { Draw } from '../domain/draw'
import { createHistory } from '../domain/picker'
import { TrendChart } from './TrendChart'
import { useAnalysis } from './useAnalysis'
import { usePicker } from './usePicker'

const history: Draw[] = Array.from({ length: 7 }, (_, i) => ({
  code: String(2026101 + i), previousCode: i ? String(2026100 + i) : null, date: '',
  resultState: i === 1 ? 'pending' : i === 3 ? 'review' : 'verified',
  reds: [1, 2, 3, 4, 5, 8], blue: i === 2 ? 6 : 8,
}))
const target: ChartSpotlight = {
  color: 'blue', number: 8, from: '2026101', to: '2026104',
  codes: ['2026101', '2026103'], hits: 1, label: '原回复的已核实样本',
}

function Chart({ spotlight }: { spotlight?: ChartSpotlight }) {
  const analysis = useAnalysis(history, null, {
    startCode: '2026106', endCode: '2026107', connected: true,
    marks: [{ id: 'ring', kind: 'circle', a: { code: '2026106', color: 'red', n: 8 } }],
  })
  const picker = usePicker(createHistory({ reds: [8], blue: 8 }), () => {}, false, false, () => {})
  return createElement(TrendChart, { analysis, picker, history, next: null, spotlight })
}

it('高亮使用原回复区间，保留待开奖和核验中行，红蓝同号只标出指定球色', () => {
  const html = renderToStaticMarkup(createElement(Chart, { spotlight: target }))
  expect(html.match(/data-code="\d+"/g)).toEqual(history.slice(0, 4).map(row => 'data-code="' + row.code + '"'))
  expect(html).toContain('蓝球 08')
  expect(html).toContain('2026101 – 2026104')
  expect(html).toContain('已核实 2 期 · 开出 1 次')
  expect(html).toContain(target.label)
  expect(html).toContain('返回助手')
  expect(html).toContain('清除高亮')
  expect(html).toContain('2026101 期蓝球08 已开出 高亮')
  expect(html).toContain('2026103 期蓝球08 未开出 高亮')
  expect(html.match(/data-spotlight="\w+"/g)).toEqual(['data-spotlight="hit"', 'data-spotlight="miss"'])
  expect(html).not.toMatch(/mark-circle|标记工具|同号高亮|trial-row|analysis-target|forecast-line/)
})

it('只标出样本内的已核实号码，零次也显示对应的未开出格', () => {
  const html = renderToStaticMarkup(createElement(Chart, {
    spotlight: { ...target, color: 'red', number: 33, hits: 0, to: '2026105' },
  }))
  expect(html).toContain('开出 0 次')
  expect(html.match(/\d+ 期红球33 未开出 高亮/g)).toEqual(['2026101 期红球33 未开出 高亮', '2026103 期红球33 未开出 高亮'])
  expect(html.match(/data-spotlight="\w+"/g)).toEqual(['data-spotlight="miss"', 'data-spotlight="miss"'])
})

it('无高亮时保留原范围、标记及试选', () => {
  const html = renderToStaticMarkup(createElement(Chart, {}))
  expect(html).toContain('data-code="2026106"')
  expect(html).toContain('data-code="2026107"')
  expect(html).toContain('data-testid="mark-circle"')
  expect(html).toContain('data-testid="trial-row"')
  expect(html).toContain('同号高亮')
  expect(html).not.toMatch(/chart-spotlight|data-spotlight=/)
})
