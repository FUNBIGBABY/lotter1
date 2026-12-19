import { expect, it } from 'vitest'
import { previewHistory } from '../data/preview'
import { assistantContext } from './assistantContext'
import type { Reference } from './assistantFollow'
import { routeAssistant } from './assistantIntent'
import type { Draw } from './draw'
import { liveQuestionRows } from './liveAnalysis'
import { createHistory } from './picker'
import { trendAnswer } from './trendSummary'
import { trendStats } from './trendStats'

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

const previous = { ...all.at(-2)!, reds: [1, 2, 3, 4, 5, 6], blue: 16 }
const ready = [...all.slice(0, -2), previous]
const tools = { previousCode: previous.code }
const agent = { ...ctx, all: ready, history: ready.slice(-10), tools }
const followAgent = { ...thread, tools }

it.each(['最近20期红球10和蓝球08分别开过几次？解释一下为什么不能只看热号来选。',
  '最近二十期中，蓝球 08 和红球 10 各开了几次？能解释一下这两个次数的差别吗？'])(
  '同一段内的红蓝球次数分开在本机核对 %s', question => {
    const route = routeAssistant(question, { ...agent, solver: tools })
    if (route.kind !== 'lookup' || typeof route.value === 'string') throw Error('未在本机查数')
    const rows = ready.slice(-20)
    expect(route.value).toEqual({ kind: 'frequency', rows, pair: { red: 10, blue: 8 } })
    const answer = trendAnswer(route.value, trendStats(rows)!)
    expect(answer).toContain('红球 10 开出 ' + rows.filter(row => row.reds.includes(10)).length + ' 次')
    expect(answer).toContain('蓝球 08 开出 ' + rows.filter(row => row.blue === 8).length + ' 次')
    expect(answer).toContain('热号不代表')
  })

it('查询不混入新选号或其他范围，用原对比范围切换颜色', () => {
  const paired = routeAssistant('近15期和之前15期比，哪些红球升温？', agent)
  if (paired.kind !== 'comparison' || typeof paired.value === 'string') throw Error('缺少对比')
  const context = { ...agent, recent: { periods: paired.value } }
  expect(routeAssistant('换蓝球再看看呢？', context)).toMatchObject({ kind: 'comparison',
    value: { color: 'blue', recent: paired.value.recent, baseline: paired.value.baseline } })
  expect(routeAssistant('换蓝球再看看呢？', agent).kind).not.toBe('comparison')
  expect(routeAssistant('红球08和蓝球01各开了几次？给我配一注', agent).kind).not.toBe('lookup')
  expect(routeAssistant('近10期红球08和蓝球17分别开了几次？', agent)).toMatchObject({
    kind: 'lookup', value: expect.stringContaining('蓝球范围') })
  expect(routeAssistant('想了解上次开奖的红球和蓝球，不用帮我买。', agent))
    .toMatchObject({ kind: 'lookup', value: { kind: 'draws', rows: [previous] } })
  for (const previousCode of [null, all.at(-1)!.code]) {
    expect(routeAssistant('想了解上次开奖号码', { ...agent, tools: { previousCode } }))
      .toMatchObject({ kind: 'lookup', value: expect.stringContaining('尚未核实') })
  }
})

it('口语保留、排除和明确换色只改指定球', () => {
  const question = '给我凑一注，这回红球务必留下09和23，蓝球别来07，参考近30期。'
  expect(routeAssistant(question, { ...agent, solver: tools })).toMatchObject({ kind: 'instruction',
    value: { action: 'ask', label: question, draft: { locked: { reds: [9, 23] }, excluded: { blues: [7] } } } })
  expect(routeAssistant('给我凑一注，别留下红球 05', agent)).toMatchObject({ value: expect.any(String) })
  for (const reject of ['别把红球08留着', '别再留下红球08', '不要把红球08给我留着']) {
    expect(routeAssistant('给我凑一注，' + reject + '，蓝球别来07', agent)).toMatchObject({ value: expect.any(String) })
  }
  expect(routeAssistant('给我一注，蓝球固定为14', agent)).toMatchObject({ value: { draft: { locked: { blue: 14 } } } })
  expect(routeAssistant('只改蓝球，02改成01，六个红球都保留。', followAgent)).toMatchObject({
    value: { follow: { reference, edit: { color: 'blue', remove: 2, replace_with: 1 } } } })
  expect(routeAssistant('只改蓝球，02改成01，蓝球都保留。', followAgent)).toMatchObject({ value: expect.any(String) })
})

it('识别先生成再核对，而非追问旧注，完整排序请求留在本机', () => {
  const ask = '请按最近100期走势推荐一注，并告诉我这一注红球里哪个出现次数最多。'
  const result = routeAssistant(ask, { ...agent, solver: tools })
  expect(result).toMatchObject({ kind: 'instruction', value: { action: 'ask', label: ask, tool: { task: 'generate_ticket' } } })
  expect(result.value).not.toHaveProperty('follow')
  for (const optOut of ['不要调用AI', '别用DeepSeek']) {
    expect(routeAssistant(optOut + '，' + ask, agent)).toMatchObject({ kind: 'lookup', value: expect.any(String) })
  }
  expect(routeAssistant('按最近三十期的频次，选出最常出现的六红一蓝，有并列就选号码大的。', agent))
    .toMatchObject({ kind: 'ranking', value: { statistics: { sample_size: 30 } } })
  expect(routeAssistant('那只看最近十二期呢？', followAgent))
    .toMatchObject({ kind: 'instruction', value: { follow: { reference } } })
})

it('普通和历史条件单注按原样本再次确认，新增要求不暗中改为普通付费选号', () => {
  const spec = { count: 1, rules: [{ kind: 'odd' as const, soft: false, values: [3], target: 0 }] }
  const source = { instruction: { action: 'ask' as const, draft }, ticket: candidate, reference, solveResult: { spec } }
  for (const archived of [undefined, { issue: '2026142', generation: 1 }]) {
    const current = { ...agent, solver: tools, ...assistantContext([{ ...source, archived }], '2026142', 1) }
    for (const text of ['再来一注，同样的要求', '再给我一注', '按刚才的要求再来一注']) {
      const route = routeAssistant(text, current)
      expect(route).toMatchObject({ kind: 'instruction', value: { solve: { spec, sample: reference } } })
      expect(route.value).not.toHaveProperty('follow')
    }
    expect(routeAssistant('再来一注，同样的要求，加上红球08', current).value)
      .toEqual(expect.stringContaining('完整的新条件'))
    expect(routeAssistant('同样的要求，再来一注', { ...current, selected: null }).value)
      .toEqual(expect.stringContaining('取消引用'))
  }
})

it('个人版生成整组只继承图上锁定，独立于引用和已选号码', () => {
  const text = '参考近20期，避开上期，给我三注，每注三奇三偶，蓝球都不同。'
  const current = { ...agent, solver: tools, draft: { ...draft, pick: candidate } }
  for (const deepseek of [true, false]) {
    expect(routeAssistant(text, { ...current, deepseek })).toMatchObject({
      kind: 'instruction', value: { action: 'ask', count: 3, draft: { pick: draft.locked },
        solve: { previous, spec: { count: 3 } } },
    })
  }
  expect(routeAssistant(text, { ...current, selected: reference }).value).toEqual(expect.stringContaining('取消引用'))
  for (const options of [{ all }, { solver: { previousCode: null } }]) {
    expect(routeAssistant(text, { ...current, ...options }).value).toEqual(expect.stringContaining('未核实'))
  }
  expect(routeAssistant('给我三注，每注三奇三偶，第四注蓝球08', current).value)
    .toEqual(expect.stringContaining('注序'))
})

it('个人版查数沿用本机单号卡，显式拒绝外发优先，旧卡不借用其他答复', () => {
  const local = routeAssistant('近20期红球08遗漏了几期', agent)
  if (local.kind !== 'lookup' || typeof local.value === 'string') throw Error('缺少本机统计')
  expect(routeAssistant('让AI解读一下', { ...agent, recent: { local: local.value } })).toMatchObject({
    kind: 'instruction', value: { action: 'ask', historyRequest: {
      rows: ready.slice(-20), query: { metric: 'omission', number: 8, color: 'red' },
    } },
  })
  for (const text of ['不要用AI分析最近10期红球08遗漏', '请用本机分析近20期蓝球频次']) {
    expect(routeAssistant(text, followAgent).kind).toBe('lookup')
  }
  expect(routeAssistant('那蓝球呢', { ...followAgent, tools: { ...tools, history: null } }))
    .toMatchObject({ kind: 'instruction', value: expect.stringContaining('重新指定') })
})

it.each([
  '给我一注，避开上期', '参考近20期，避开上期给一注', '排除上次开奖的号码给我一注',
  '别和上一期有重号，来一注吧', '避开上期的红球和蓝球，来一注', '上期红球和蓝球都不要，给我一组',
  '给我一注，避开上期。为什么这么选？', '参考近 20 期，避开上期给我一注',
])('上期是独立的排除条件，不把统计窗口缩成一期 %s', text => {
  expect(routeAssistant(text, agent)).toMatchObject({ kind: 'instruction', value: {
    action: 'ask', label: text, tool: { task: 'avoid_previous', previous },
  } })
  expect(liveQuestionRows(text, agent.history, ready, undefined, true)).toEqual(ready.slice(text.includes('20') ? -20 : -10))
})

it('必须有紧邻且经核实的上期，按球色合并锁定和排除条件', () => {
  const prompt = '给我一注，避开上期'
  for (const context of [
    { ...ctx, tools: { previousCode: all.at(-1)!.code } }, { ...agent, tools: { previousCode: null } },
    { ...agent, tools: { previousCode: all.at(-3)!.code } },
  ]) expect(routeAssistant(prompt, context).value).toEqual(expect.stringContaining('未核实'))
  for (const locked of [{ reds: [1], blue: null }, { reds: [], blue: 16 }]) {
    expect(routeAssistant(prompt, { ...agent, draft: { ...draft, locked } }).value).toEqual(expect.stringContaining('冲突'))
  }
  expect(routeAssistant(prompt + '，保留红球01', agent).value).toEqual(expect.stringContaining('冲突'))
  const excluded = { reds: [], blues: Array.from({ length: 15 }, (_, i) => i + 1) }
  expect(routeAssistant(prompt, { ...agent, draft: { ...draft, excluded } }).value).toEqual(expect.stringContaining('冲突'))
  expect(routeAssistant(prompt + '，保留红球16，蓝球01', agent).value).toMatchObject({
    draft: { locked: { reds: [16], blue: 1 } }, tool: { task: 'avoid_previous' },
  })
})

it.each(['不用避开上期给一注', '别排除上期', '只避开上期蓝球', '避开上期的红球', '避开上期来两注', '修改蓝球改成03，避开上期'])(
  '需要澄清的排除要求在本机拦下 %s', text => {
    expect(routeAssistant(text, agent)).toEqual({ kind: 'instruction', value: expect.any(String) })
  })

it.each(['为什么这么选？', '为什么选了红球 01？', '解释一下这注，别换号', '只解释一下这注的蓝球，不要选号', '这注怎么选的', '为什么这么选？别给我换一注'])(
  '解释原注只读取有效引用，缺失、取消都不发 %s', text => {
    expect(routeAssistant(text, followAgent).value).toEqual({
      action: 'ask', label: text, draft, tool: { task: 'explain_ticket' }, follow: { reference },
    })
    expect(routeAssistant(text, agent).value).toEqual(expect.stringContaining('没有可引用'))
    expect(routeAssistant(text, { ...followAgent, selected: null }).value).toEqual(expect.stringContaining('取消引用'))
  })

it('连续解释时追溯被解释的原注，普通答复不带出此前的候选', () => {
  const another = { ...reference, token: 'b'.repeat(64), candidate: { ...candidate, blue: 4 } }
  const answer = { ...reference, token: 'c'.repeat(64), candidate: null }
  const context = { ...followAgent, recent: { reference: answer }, ...assistantContext([reference, another, answer].map(ref => ({
    ticket: ref.candidate, reference: ref, instruction: { draft, action: 'ask' as const },
  })), reference.issue, reference.generation) }
  expect(routeAssistant('再详细解释一下', { ...context, tools: { ...tools, explained: reference } }).value)
    .toMatchObject({ tool: { task: 'explain_ticket' }, follow: { reference } })
  expect(routeAssistant('再详细解释一下', context).value).not.toHaveProperty('tool')
})

it.each(['帮我随机生成一注', '让助手给我选一注', '给我一注', '请参考最近20期，帮我选一注双色球',
  '这次给我选一注，选到就一定能中大奖吗？'])('只在真实预算模式为明确的普通单注启用工具 %s', text => {
  expect(routeAssistant(text, agent).value).toMatchObject({ action: 'ask', label: text, tool: { task: 'generate_ticket' } })
  for (const context of [ctx, { ...agent, deepseek: false }, { ...agent, live: false }]) {
    expect(routeAssistant(text, context).value).not.toHaveProperty('tool')
  }
})

it.each([
  ['请根据最近20期中奖球预测最有可能的一注球', 'ticket'], ['分析开奖走势', 'analysis'],
  ['近10期连号分析', undefined], ['把蓝球改为03', undefined], ['生成两注', undefined],
  ['近20期帮我挑一注，别有连号', 'ticket'], ['按之前的思路再选一期', undefined],
  ['双色球的奖级是怎么划分的？', undefined],
] as const)('直答可声明交付类型，不改变编辑、查询及批量入口 %s', (text, output) => {
  const direct = routeAssistant(text, thread)
  const actual = routeAssistant(text, followAgent)
  if (!output) return expect(actual).toEqual(direct)
  if (direct.kind !== 'instruction' || typeof direct.value === 'string') throw Error('缺少原始请求')
  expect(actual).toEqual({ kind: 'instruction', value: { ...direct.value, expectedOutput: output } })
})

// Fixed regressions from the 75-message trial. Check what would actually be
// sent to the model, not whether a particular keyword matched.
it.each([
  '近20期帮我挑一注，别有连号',
  '我想要一注红球三区各取两个、蓝球取偶数，给我看看搭配思路。',
  '今天只买一注，帮我选个冷门一点的，别全是热号。',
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

// Same six red balls, alternating blue ones and a pending issue at the end.
// The chart has nine verified results, the explicitly requested window has 20.
const uniform = all.map((row, i) => row.resultState !== 'verified' ? row :
  { ...row, reds: [1, 4, 5, 10, 12, 33], blue: 1 + i % 2 })
const ranked = { ...ctx, all: uniform, history: uniform.slice(-10) }
const top = '给我一注，取近20期次数最多的6个红球和1个蓝球，同次数取小号。'
it('完整的频次排序要求中，同频取小号或大号不触发形态限制', () => {
  for (const text of [top, top.replace('小号', '大号')]) {
    expect(routeAssistant(text, { ...ranked, solver: tools })).toEqual(routeAssistant(text, ranked))
  }
})

it.each([
  [top, 1],
  ['按最近二十期出现次数最多的六红一蓝，组成一注。', 1],
  ['帮我挑最近20期最热的6红+1蓝，同频优先取大号', 2],
] as const)('按已核实期数在本机取号且不依赖模型 %s', (text, blue) => {
  expect(routeAssistant(text, { ...ranked, deepseek: false })).toMatchObject({
    kind: 'ranking', value: {
      ticket: { reds: [1, 4, 5, 10, 12, 33], blue },
      statistics: { sample_size: 20 }, range: all.at(-21)!.code + ' – ' + all.at(-2)!.code,
    },
  })
})

it('没有指定期数时取当前范围，冷号包括零次，并按同频规则排序', () => {
  expect(routeAssistant('请取次数最少的6红1蓝，同频选大号', ranked)).toMatchObject({
    kind: 'ranking', value: { ticket: { reds: [27, 28, 29, 30, 31, 32], blue: 16 }, statistics: { sample_size: 9 } },
  })
})

it('范围不足、排除或锁定冲突、已选引用均先说明，不能偷偷换一个号码', () => {
  const error = expect.stringContaining('冲突')
  for (const change of [
    { excluded: { reds: [33], blues: [] } }, { excluded: { reds: [], blues: [1] } },
    { locked: { reds: [3], blue: null } }, { locked: { reds: [], blue: 2 } },
  ]) {
    expect(routeAssistant(top, { ...ranked, draft: { ...draft, ...change } })).toEqual({ kind: 'ranking', value: error })
  }
  expect(routeAssistant(top, { ...ranked, selected: reference })).toEqual({
    kind: 'ranking', value: expect.stringContaining('取消引用'),
  })
  expect(routeAssistant(top.replace('20', '101'), ranked)).toEqual({ kind: 'ranking', value: expect.any(String) })
})

it.each([
  '别取近20期次数最多的6红1蓝', '近20期最热的6红1蓝，红球必须有03', '取次数最多的6红和最少的1蓝',
  '统计近20期次数最多的6个红球', '来一注，尽量偏热', '按近20期给我两注最热的6红1蓝',
  '一注最少6红1蓝', '选6红和次数最多的1蓝',
])('保留附加条件、否定、软偏好和多注的原始意图 %s', text => {
  expect(routeAssistant(text, ranked).kind).not.toBe('ranking')
  expect(routeAssistant(top, { ...ranked, live: false }).kind).not.toBe('ranking')
})
