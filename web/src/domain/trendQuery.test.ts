import { expect, it } from 'vitest'
import type { Draw } from './draw'
import { trendQuery } from './trendQuery'

const current = { reds: [1, 2, 3, 4, 5, 6], blue: 7 }
const previous = { ...current, blue: 8 }
const selected = { ...current, blue: 9 }
const saved = [{ ...current, blue: 10 }, { ...current, blue: 11 }]
const all: Draw[] = Array.from({ length: 100 }, (_, i) => ({
  ...current, code: String(2026042 + i), date: '', previousCode: i ? String(2026041 + i) : null,
  resultState: i === 99 ? 'pending' : i === 97 ? 'review' : 'verified',
}))
const history = all.slice(20, 30)
const ctx = { history, all, current, previous, saved }

it('默认只用可见范围，指定近 N 期则从全量末端截取原始行，不跳过待核实或补足', () => {
  expect(trendQuery('看看红球冷热', ctx)).toEqual({ kind: 'frequency', color: 'red', rows: history })
  expect(trendQuery('最近的二十一期统计', ctx)).toEqual({ kind: 'overview', rows: all.slice(-21) })
  expect(trendQuery('近一百期走势统计', ctx)).toEqual({ kind: 'overview', rows: all })
  expect(trendQuery('过去 １０ 期的红球 ０２ 出现几次？', ctx)).toEqual({
    kind: 'frequency', color: 'red', ball: { color: 'red', number: 2 }, rows: all.slice(-10),
  })
  expect(trendQuery('蓝球07遗漏多少期', ctx)).toEqual({
    kind: 'omission', color: 'blue', ball: { color: 'blue', number: 7 }, rows: history,
  })
  expect(trendQuery('近两期红33有多少期没开出', ctx)).toMatchObject({
    kind: 'omission', ball: { color: 'red', number: 33 }, rows: all.slice(-2),
  })
})

it.each([
  ['和值', 'sum'], ['单双', 'odd'], ['奇偶比', 'odd'], ['大小', 'size'],
  ['三区分布', 'zone'], ['连号出现几次', 'consecutive'], ['重号', 'repeat'],
])('识别单项形态 %s', (text, metric) => {
  expect(trendQuery('近 3 期的' + text, ctx)).toEqual({ kind: 'shape', metric, rows: all.slice(-3) })
})

it('同时查询多种形态时展示整体形态', () => {
  expect(trendQuery('统计和值、奇偶、大小、三区、连号和重号', ctx)).toEqual({ kind: 'shape', rows: history })
})

it.each(['最新一期', '上一期开奖号码', '2026141', '第2026141期开奖号码', '2026141 期的开奖结果'])('定位单期 %s', text => {
  expect(trendQuery(text, ctx)).toEqual({ kind: 'draws', rows: all.slice(-1) })
})

it('按本机期号的实际顺序含首尾取区间，也适用于跨年', () => {
  expect(trendQuery('最近十期开奖明细', ctx)).toEqual({ kind: 'draws', rows: all.slice(-10) })
  expect(trendQuery('第2026132期至第2026140期详情', ctx)).toEqual({ kind: 'draws', rows: all.slice(-10, -1) })
  const across = [all[99], { ...all[99], code: '2027001' }]
  expect(trendQuery('2026141 - 2027001 期冷热', { ...ctx, all: across })).toEqual({ kind: 'frequency', rows: across })
})

it.each([
  '近0期', '近-3期走势', '近1.5期遗漏', '最近一千期走势', '近5期与近10期的冷热对比',
  '近10期和2026141期重号', '第2026001期开奖结果', '2026141 到 2026132 期详情',
  '2026041—2026141期走势', '近101期走势', '过去一百零一期连号',
])('含糊、缺失或超界的样本返回本机提示 %s', text => {
  expect(trendQuery(text, ctx)).toEqual(expect.any(String))
})

it('不足指定范围不会改用可见样本', () => {
  expect(trendQuery('近11期遗漏', { ...ctx, all: history })).toContain('10 期')
  expect(trendQuery('查历史', { ...ctx, history: [] })).toContain('请选择')
})

it.each([
  ['上一注过去100期出现过吗', previous], ['这组历史开过吗', previous], ['上一注在当前范围内出现过吗', previous],
  ['上一注在近50期内出现了几次', previous],
  ['当前试选号码在过去100期出现过吗', current], ['上一注与过去100期开奖号码有几个重号', previous],
  ['我当前试选的号码历史重合', current], ['本期号码单第 2 注查重', saved[1]],
  ['第一注已存号码开过吗', saved[0]], ['我刚才生成的号码有历史重合吗', previous],
  ['01 02 03 04 05 06 + 07 在过去99期出现过吗', current],
  ['红球 06、02、03、04、05、01 蓝球 07 开过吗', current],
  ['这注 ０１，０２，０３，０４，０５，０６＋０７ 有没有开过', current],
] as const)('核对一注 %s', (text, ticket) => {
  expect(trendQuery(text, ctx)).toMatchObject({ kind: 'overlap', ticket })
})

it('明确试选或已存号码优先，指代优先所选候选，再取最近一注，最后取当前试选', () => {
  const picked = { ...ctx, selected }
  expect(trendQuery('这一注近10期出现过吗', picked)).toMatchObject({ ticket: selected, rows: all.slice(-10) })
  expect(trendQuery('当前试选过去100期出现过吗', picked)).toMatchObject({ ticket: current, rows: all })
  expect(trendQuery('已存第一注有重合吗', picked)).toMatchObject({ ticket: saved[0] })
  const none = { ...ctx, previous: null }
  expect(trendQuery('上一注查重', none)).toContain('没有')
  expect(trendQuery('这注查重', none)).toMatchObject({ ticket: current })
  expect(trendQuery('当前试选查重', { ...picked, current: null })).toContain('完整')
})

it.each([
  '红球34出现几次', '蓝球17遗漏多少期', '蓝球00有几期没出', '02 出现几次', '红球2.5出现几次',
  '红球 02 3 开过吗', '红球002出现几次',
  '红球01、02遗漏', '蓝球07和红球01出现几次', '已存第三注查重', '已存号码历史重合',
  '第0注查重', '第一注与第二注查重', '01 01 03 04 05 06 + 07 过去100期出现过吗',
  '01 02 03 04 05 + 06 07 开过吗', '01 02 03 04 05 06 + 17 历史重合',
  '01 02 03 04 05 06 过去100期出现过吗', '-01 02 03 04 05 06 + 07 过去100期出现过吗',
  '近100期重合' + '字'.repeat(256), '邮箱 a＠b.com 近30期冷热', '密码 abc 和值', '历史开奖 https://example.com',
])('无效号码、敏感信息和非法输入留在本机，不能回退到其他候选或付费路径 %#', text => {
  expect(trendQuery(text, ctx)).toEqual(expect.any(String))
})

it.each([
  '为什么最近5期的频次不能预测下一期？', '过去7期中出现次数多的球一定会再开吗？',
  '你可以根据过去10期中奖走势为我生成一期吗', '根据近10期走势生成一注',
  '怎么理解近十期的频次？', '这次想要奇偶均衡，能生成一注吗？', '我喜欢连号，可以怎么选？',
  '根据最近十期的走势帮我选一注', '上一注的蓝球换成07', '为什么选了这一注？',
  '比较已存方案', '统计开出次数', '分析当前走势', '保留红球 08、16，排除蓝球 05',
  '保留红球 01 02 03 04 排除蓝球 05', '这次用红球 01 02 03 04', '这次红球 01 02 03 04',
  '比较已保存方案', '对比已保存号码单', '上一注中出现次数', '上一注近10期各个号码出现几次',
  '生日 2000-01-06', '记住我喜欢连号',
])('原有解释、选号、追问和偏好路径保持不变 %s', text => {
  expect(trendQuery(text, ctx)).toBeUndefined()
})
