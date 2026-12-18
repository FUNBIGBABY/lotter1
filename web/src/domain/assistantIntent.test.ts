import { expect, it } from 'vitest'
import { previewHistory } from '../data/preview'
import { assistantContext } from './assistantContext'
import type { Reference } from './assistantFollow'
import { routeAssistant } from './assistantIntent'
import type { Draw } from './draw'
import { liveQuestionRows } from './liveAnalysis'
import { createHistory } from './picker'

// Keep a pending issue at the end: a 20-row chart contains only 19 results.
const all: Draw[] = previewHistory.map((r, i) => i === previewHistory.length - 1
  ? { ...r, resultState: 'pending', reds: [], blue: null } : { ...r, resultState: 'verified' })
const history = all.slice(-10)
const draft = createHistory({ reds: [], blue: null }).present
const ctx = { live: true, deepseek: true, all, history, saved: [], ...assistantContext([], '2026142', 1), draft }
const candidate = { reds: [1, 4, 5, 10, 12, 33], blue: 2 }
const reference: Reference = { issue: '2026142', generation: 1, token: 'a'.repeat(64),
  from_issue: all.at(-21)!.code, to_issue: all.at(-2)!.code, candidate, answer: '一注参考' }
const thread = { ...ctx, recent: { reference },
  ...assistantContext([{ reference, ticket: candidate, instruction: { action: 'ask', draft } }], '2026142', 1) }

// Fixed regressions from the 75-message trial. Check what would actually be
// sent to the model, not whether a particular keyword matched.
it.each([
  '近20期帮我挑一注，别有连号',
  '我想要一注红球三区各取两个、蓝球取偶数，给我看看搭配思路。',
  '今天只买一注，帮我选个冷门一点的，别全是热号。',
  '给我一注，取近20期次数最多的6个红球和1个蓝球，同次数取小号。',
  '请根据最近20期中奖球预测最有可能的一注球',
  '你可以根据过去10期中奖走势为我生成一期吗',
])('单注需求保留原文，不被统计查询截走 %s', text => {
  expect(routeAssistant(text, ctx)).toEqual({ kind: 'instruction', value: { action: 'ask', label: text, draft } })
})

it.each([
  ['根据最近20期，保留红球08和16，排除蓝球05，给我一注', [8, 16], [5]],
  ['想参考这二十期来一注，红球08必须有，蓝球别选08', [8], [8]],
] as const)('新指令不误改之前的候选 %s', (text, reds, blues) => {
  for (const context of [ctx, thread]) {
    const route = routeAssistant(text, context)
    expect(route).toMatchObject({ kind: 'instruction', value: { action: 'ask', label: text,
      draft: { locked: { reds }, excluded: { reds: [], blues } } } })
    expect(route.value).not.toHaveProperty('follow')
  }
})

it.each([
  ['给我两注，不要3连号', 2, [], null, []],
  ['我要两注，不要4和7做蓝球', 2, [], null, [4, 7]],
  ['我想要四注，保留红球10，蓝球避开08，尽可能分散些。', 4, [10], null, [8]],
  ['我想守号，给我来两组，每一组必须有红球08和16，蓝球固定03。', 2, [8, 16], 3, []],
] as const)('多注条件、球色和数量分别解析 %s', (text, count, reds, blue, blues) => {
  const route = routeAssistant(text, ctx)
  expect(route).toMatchObject({ kind: 'instruction', value: { count, label: text,
    draft: { locked: { reds, blue }, excluded: { reds: [], blues } } } })
})

it('明确样本范围在提问、统计与本机追问间一致，保留图表当前范围', () => {
  const expected = all.slice(-21, -1)
  const question = routeAssistant('看看20期走势，推荐一注', ctx)
  if (question.kind !== 'instruction' || typeof question.value === 'string') throw Error('缺少选号指令')
  expect(question.value.action).toBe('ask')
  expect(liveQuestionRows(question.value.label, history, all)).toEqual(expected)
  const lookup = routeAssistant('最近20期，红球10开了几次？', ctx)
  if (lookup.kind !== 'lookup' || typeof lookup.value === 'string') throw Error('缺少统计')
  expect(lookup.value).toMatchObject({ kind: 'frequency', rows: expected, ball: { color: 'red', number: 10 } })
  expect(routeAssistant('那蓝球08呢？', { ...ctx, recent: { local: lookup.value } })).toMatchObject({
    kind: 'lookup', value: { rows: expected, ball: { color: 'blue', number: 8 } },
  })
  expect(routeAssistant('当前范围连号统计', ctx)).toMatchObject({ kind: 'lookup', value: { rows: history } })
  expect(routeAssistant('近20期的连号', { ...ctx, live: false })).toMatchObject({
    kind: 'lookup', value: { rows: all.slice(-20) },
  })
})

it.each(['红球别动，蓝球改成09', '红球不动，蓝球改成09'])('改球要有可用的引用 %s', text => {
  expect(routeAssistant(text, thread)).toMatchObject({ kind: 'instruction', value: {
    follow: { reference, edit: { color: 'blue', remove: 2, replace_with: 9 } },
  } })
  expect(routeAssistant(text, ctx).value).toEqual(expect.stringContaining('没有可引用'))
})

it('没有交付上一注时，先澄清指代，不凭空解释蓝球', () => {
  const text = '为什么蓝球选它？'
  expect(routeAssistant(text, ctx).value).toEqual(expect.stringContaining('没有可引用'))
  expect(routeAssistant(text, thread).value).toMatchObject({ action: 'ask', follow: { reference } })
})

it.each([
  ['近20期连号出现几次？', 'lookup'], ['查一下最近20期冷门红球', 'lookup'],
  ['近20期连号出现几次？不要给我选号。', 'lookup'], ['别推荐号码，只查近20期红球10开了几次', 'lookup'],
  ['已存第1注和上期重合吗', 'lookup'], ['近10期和前10期哪些蓝球升温了', 'comparison'],
  ['比较三种选号策略', 'strategy'], ['按分散策略选两注', 'strategy'],
  ['记住红球08', 'preference'], ['按我的偏好选一注', 'preference'],
])('查询、策略和偏好的独立入口仍有效 %s', (text, kind) => {
  expect(routeAssistant(text, ctx).kind).toBe(kind)
})

it('输入矛盾时先提示，纯统计追问不能误带历史候选', () => {
  expect(typeof routeAssistant('保留红球08，排除红球08，给我一注', ctx).value).toBe('string')
  expect(routeAssistant('最近20期红球10出现几次？', thread).kind).toBe('lookup')
  const edited = routeAssistant('为什么选这几个红球？', { ...thread, selected: null })
  expect(edited.value).not.toHaveProperty('follow')
})
