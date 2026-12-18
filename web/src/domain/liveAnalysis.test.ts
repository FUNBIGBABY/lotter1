import { expect, it } from 'vitest'
import { previewHistory } from '../data/preview'
import type { Reference } from './assistantFollow'
import type { Draw } from './draw'
import { analysisFacts, asksForInterpretation, continueLocal, continuesAnalysis, liveQuestionRows, recentVerifiedRows } from './liveAnalysis'
import { trendQuery, type TrendQuery } from './trendQuery'
import { trendStats } from './trendStats'
import { trendAnswer } from './trendSummary'

const all: Draw[] = previewHistory.slice(0, -1).map(row => ({ ...row, resultState: 'verified' }))
const visible = all.slice(-10)
const reference: Reference = {
  issue: '2026142', generation: 1, from_issue: '2026112', to_issue: '2026141',
  token: 'a'.repeat(64), candidate: null, answer: '按已核实的历史分析。',
}
const lookup = (text: string) => liveQuestionRows(text, visible, all)
const local: TrendQuery = { kind: 'omission', color: 'red', ball: { color: 'red', number: 8 }, rows: all.slice(-30) }

it.each(['请根据最近20期中奖球预测最有可能的一注球', '请解读过往二十期的分布', '分析 ２０ 期的和值', '请按过去的20期帮我生成一期'])(
  'L05 支持图表外已加载的明确范围 %s', text => {
    expect(lookup(text)).toEqual(all.slice(-20))
  },
)

it.each(['看看20期走势，推荐一注', '看一下二十期，选一注', '按 ２０ 期走势选一注',
  '20期走势，蓝球选08', '结合二十期数据，保留红08、16，生成一期'])(
  'AI01 未带「最近」的明确期数也能取足样本 %s', text => {
    expect(lookup(text)).toEqual(all.slice(-20))
  })

it('期号、号码和选号数量不能当成最近期数', () => {
  expect(lookup('看看第2026132期')).toEqual([visible[0]])
  expect(lookup('看看2026132到2026134期')).toEqual(visible.slice(0, 3))
  expect(lookup('帮我看看红球20，给我生成一期')).toBe(visible)
  for (const invalid of ['看看第20期', '第二十期走势', '看看10到20期', '看看20期或10期', '近10期和20期',
    '看看20期，近10期也行', '参考第2026132期，看20期走势', '看看+20期', '看看20期，邮箱']) {
    expect(typeof lookup(invalid), invalid).toBe('string')
  }
})

it('引用沿用原始范围，明确改期时重算，指定图上范围时回到当前图表', () => {
  expect(lookup('生成一注并说明思路')).toBe(visible)
  expect(liveQuestionRows('再详细解释一下', visible, all, reference)).toEqual(all.slice(-30))
  expect(liveQuestionRows('那换成近20期呢？', visible, all, reference)).toEqual(all.slice(-20))
  expect(liveQuestionRows('换成20期呢', visible, all, reference)).toEqual(all.slice(-20))
  expect(liveQuestionRows('用图上的范围呢', visible, all, reference)).toBe(visible)
  expect(liveQuestionRows('再解释一下', visible, visible, reference)).toContain('不包含引用范围')
  expect(lookup('请解读第2026131期至第2026133期')).toEqual(all.slice(-11, -8))
  expect(lookup('请分析2026132期')).toEqual([visible[0]])
})

it.each(['近100期选一注', '根据近0期选号', '最近-5期', '近10期和前5期', '第2026133至2026131期',
  '按近10到20期推荐', '近1.5期', '分析第2027001期', '近20期密码', '请分析https://invalid.example'])(
  'L05 不把超限、无效、敏感或多段范围静默改用当前图表 %s', text => {
    expect(typeof lookup(text)).toBe('string')
  },
)

it('遇到待核验保留中间行，重号不跨未核实和缺期，默认窗口不扩展', () => {
  const rows = visible.map((r, i): Draw => i === 9 || i === 7 ? {
    ...r, resultState: i === 9 ? 'pending' : 'review', reds: [], blue: null,
  } : { ...r, gapBefore: i === 6 })
  const scope = liveQuestionRows('最近3期选一注', rows.slice(-2), rows)
  expect(scope).toEqual(rows.slice(5, 9))
  expect(recentVerifiedRows(rows, 3)).toEqual(scope)
  expect(continueLocal('那最近三期呢？', local, rows)).toEqual({ ...local, rows: scope })
  expect(continueLocal('那换成近九期呢？', local, rows)).toContain('只有 8 期')
  if (typeof scope === 'string') throw Error(scope)
  expect(analysisFacts(scope)).toMatchObject({ verified: 3, skipped: 1, gaps: 1, comparableDraws: 0 })
  expect(liveQuestionRows('最近9期选一注', rows, rows)).toContain('只有 8 期')
  expect(liveQuestionRows('分析最近一期', rows, rows)).toEqual([rows[8]])
  expect(liveQuestionRows('请帮我分析', rows.slice(-1), rows)).toContain('暂无')
  expect(analysisFacts(rows.slice(-1))).toBeUndefined()
})

it('近期窗口在历史不足或跨度超过 100 行时给出提示', () => {
  for (const value of [0, -1, 1.5, Number.NaN, Infinity, all.length + 1]) {
    expect(typeof recentVerifiedRows(all, value)).toBe('string')
  }
  const longer = Array.from({ length: 101 }, (_, i): Draw => ({
    ...all[0], code: String(2026001 + i), resultState: i === 1 ? 'review' : 'verified',
  }))
  expect(recentVerifiedRows(longer, 100)).toContain('最多')
  expect(recentVerifiedRows(longer, 99)).toEqual(longer.slice(2))
})

it('与后端固定 10、20、30 期均值和连续期对独立对照', () => {
  expect(analysisFacts(visible)).toMatchObject({
    sums: { min: 54, max: 138, mean: 96.6 }, spans: { min: 17, max: 30, mean: 25.3 },
    odd: 28, even: 32, small: 31, large: 29, zones: [22, 21, 17],
    consecutiveDraws: 5, repeatDraws: 6, comparableDraws: 9,
  })
  expect(analysisFacts(all.slice(-20))).toMatchObject({ sums: { mean: 96.8 }, spans: { mean: 24.4 } })
  expect(analysisFacts(all.slice(-30))).toMatchObject({ sums: { mean: 95.5 }, spans: { mean: 24.7 } })
})

it.each(['那换成近30期呢？', '改用二十期', '再详细解释一下', '那蓝球呢', '按这个思路选一注', '那跨度呢'])(
  'L05 短追问承接最近答复 %s', text => expect(continuesAnalysis(text)).toBe(true),
)

it.each(['帮我选一注', '为什么最近5期不能预测下期', '蓝球换成07', '换成蓝球08呢', '解释一下近20期走势'])(
  '普通问题和换球指令不会因短句识别串到上下文 %s', text => expect(continuesAnalysis(text)).toBe(false),
)

it('本机统计连续切换指标、颜色和范围，票据不作为统计上下文', () => {
  expect(continueLocal('那蓝球07呢', local, all)).toMatchObject({ kind: 'omission', color: 'blue',
    ball: { color: 'blue', number: 7 }, rows: local.rows })
  expect(continueLocal('那换成近20期呢', local, all)).toEqual({ ...local, rows: all.slice(-20) })
  expect(continueLocal('那蓝球17呢', local, all)).toContain('01–16')
  expect(continueLocal('那跨度呢', local, all)).toEqual({ kind: 'shape', metric: 'span', rows: local.rows })
  expect(continueLocal('那蓝球呢', { ...local, kind: 'overlap' }, all)).toBeUndefined()
})

it('区分本机跨度查询与模型解读', () => {
  const question = '近10期的跨度是多少'
  expect(asksForInterpretation(question)).toBe(false)
  expect(asksForInterpretation('请解读近 30 期的和值、跨度和重号')).toBe(true)
  const query = trendQuery(question, { all, history: visible, current: null, saved: [] })
  if (typeof query !== 'object') throw Error('未找到跨度查询')
  expect(trendAnswer(query, trendStats(query.rows)!)).toContain('跨度 17–30，平均 25.30')
})
