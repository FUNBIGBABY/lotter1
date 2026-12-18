import { expect, it } from 'vitest'
import { previewHistory } from '../data/preview'
import type { Instruction } from './assistantCommands'
import { assistantContext } from './assistantContext'
import { matchesEdit, type Reference } from './assistantFollow'
import { routeAssistant } from './assistantIntent'
import type { Draw } from './draw'
import { liveQuestionRows } from './liveAnalysis'
import { createHistory, type Draft } from './picker'

const issue = '2026146'
const all: Draw[] = previewHistory.map(r => ({ ...r, resultState: 'verified' }))
const history = all.slice(-10)
const empty = createHistory().present
const ticket = { reds: [3, 8, 14, 20, 25, 31], blue: 6 }
const reference: Reference = { issue, generation: 1, token: 'a'.repeat(64), answer: '本次参考',
  candidate: ticket, from_issue: all.at(-20)!.code, to_issue: all.at(-1)!.code }
const rules = { reds: [8], blue: null }
const draft: Draft = { ...empty, pick: rules, locked: rules, excluded: { reds: [21], blues: [8] } }
const first = { reference, ticket, instruction: { action: 'ask' as const, draft, label: '上一条提问不应再次发出' } }
const analysis = { ...reference, candidate: null, answer: '30 期分析', token: 'b'.repeat(64), from_issue: all.at(-30)!.code }
const second = { reference: analysis, ticket: null, instruction: { action: 'analyze' as const, draft: empty } }
const initial = { live: true, deepseek: true, all, history, saved: [], draft: empty,
  ...assistantContext([], issue, 1) }
const ctx = { ...initial, recent: { reference }, ...assistantContext([first], issue, 1) }
const mixed = { ...ctx, recent: { reference: analysis }, ...assistantContext([first, second], issue, 1) }
const repeat = '再来一注，同样的要求'
const fix = '我说错了，红球不是08，是18，别的都不变'
const idea = '那按这个思路帮我配一注吧'
function ask(text: string, context: Parameters<typeof routeAssistant>[1] = ctx): Instruction {
  const route = routeAssistant(text, context)
  if (route.kind !== 'instruction' || typeof route.value === 'string') throw Error(JSON.stringify(route))
  return route.value
}

it.each([repeat, '还是同样要求，换一注吧', '照上次的条件推荐一注', '条件不变，再选一注', '再来一注',
  '按上一注的条件，再来一注', '再来一注，条件跟上一注一样'])(
  '按最近一注的必要条件继续，文字解读不会顶替它 %s', line => {
    const instruction = ask(line, mixed)
    expect(instruction).toEqual({ action: 'ask', label: line, draft, follow: { reference } })
    expect(JSON.stringify(instruction)).not.toContain(first.instruction.label)
    expect(liveQuestionRows(line, history, all, instruction.follow?.reference)).toEqual(all.slice(-20))
  })

it('明确改期与追加条件同时生效，保留原条件，不修改原草稿', () => {
  const line = '同样要求，改成近30期，再来一注，排除红球11'
  const request = ask(line)
  expect(request.draft).toMatchObject({ locked: rules, excluded: { reds: [11, 21], blues: [8] } })
  expect(liveQuestionRows(line, history, all, request.follow?.reference)).toEqual(all.slice(-30))
  expect(draft.excluded.reds).toEqual([21])
  expect(typeof routeAssistant('同样的要求，再来一注，避开红球08', ctx).value).toBe('string')
})

it('分析延续只引用最后一次答复，手动点选优先，独立的新选号与免费查询不自动带入', () => {
  expect(ask(idea, mixed)).toMatchObject({ follow: { reference: analysis }, draft: empty })
  expect(ask(idea, { ...mixed, selected: reference })).toMatchObject({ follow: { reference }, draft })
  expect(ask('那换成近30期呢？')).toMatchObject({ follow: { reference }, draft })
  expect(ask('按最近10期推荐一注')).not.toHaveProperty('follow')
  expect(ask('别沿用刚才的条件，给我一注')).toEqual({
    action: 'ask', draft: empty, label: '别沿用刚才的条件，给我一注',
  })
  expect(ask('给我一注，蓝球固定08').draft.locked).toEqual({ reds: [], blue: 8 })
  expect(routeAssistant('近20期红球08开过几次', ctx).kind).toBe('lookup')
  expect(routeAssistant('查一下最近20期红球10开了几次，然后不要给我选号。', ctx).kind).toBe('lookup')
  expect(typeof routeAssistant('别沿用刚才的条件', ctx).value).toBe('string')
})

it('复现第27次实测，纠正旧必选，保留其余六球和排除，拦截换掉整注的结果', () => {
  const corrected = ask(fix)
  const edit = { color: 'red' as const, remove: 8, replace_with: 18 }
  const keep = { reds: [18], blue: null }
  expect(corrected).toEqual({ action: 'ask', label: fix, follow: { reference, edit },
    draft: { ...draft, locked: keep, pick: keep } })
  expect(matchesEdit(ticket, edit, { reds: [3, 14, 18, 20, 25, 31], blue: 6 })).toBe(true)
  expect(matchesEdit(ticket, edit, { reds: [6, 9, 12, 16, 18, 27], blue: 5 })).toBe(false)
  expect(ask('只换蓝球').follow?.edit).toMatchObject({ color: 'blue', remove: 6 })
  expect(ask('其他条件不变，只把蓝球改成09').follow?.edit).toEqual({ color: 'blue', remove: 6, replace_with: 9 })
  expect(ask('红球08换掉，其他别动').draft.locked.reds).toEqual([])
  expect(draft.locked.reds).toEqual([8])
})

it('补齐条件沿用当时的手选，普通提问不携带未锁定的试选或后来手选的号码', () => {
  const picked = { ...draft, pick: { reds: [3, 8], blue: 6 } }
  const current = createHistory({ reds: [2, 4], blue: 9 }).present
  for (const action of ['ask', 'complete'] as const) {
    const turn = { ...first, instruction: { action, draft: picked }, archived: { issue, generation: 1 } }
    const saved = { ...ctx, draft: current, ...assistantContext([turn], issue, 1) }
    const required = action === 'ask' ? draft.locked : picked.pick
    expect(ask(repeat, saved).draft).toEqual({ ...draft, pick: required, locked: required })
    if (action === 'complete') expect(ask('蓝球不是06，是09', saved).draft.locked.blue).toBe(9)
  }
})

it('图上当前的锁排与旧条件合并，冲突和图上锁定均不能被纠错覆盖', () => {
  const locked = { reds: [14], blue: null }
  const current = { ...empty, pick: locked, locked, excluded: { reds: [9], blues: [2] } }
  expect(ask(repeat, { ...ctx, draft: current }).draft).toMatchObject({
    locked: { reds: [8, 14], blue: null }, excluded: { reds: [9, 21], blues: [2, 8] },
  })
  expect(routeAssistant(fix, { ...ctx, draft }).value).toEqual(expect.stringContaining('锁定'))
  expect(typeof routeAssistant(repeat, { ...ctx, draft: { ...empty, excluded: { reds: [8], blues: [] } } }).value).toBe('string')
  expect(typeof routeAssistant('蓝球换成08', ctx).value).toBe('string')
  expect(typeof routeAssistant('红球08改为21', ctx).value).toBe('string')
})

it.each([repeat, fix, idea, '只换蓝球'])('无上文、取消引用和失效签名不发起独立付费请求 %s', text => {
  expect(typeof routeAssistant(text, initial).value).toBe('string')
  expect(routeAssistant(text, { ...ctx, selected: null }).value).toEqual(expect.stringContaining('已取消引用'))
  expect(typeof routeAssistant(text, { ...ctx, selected: { ...reference } }).value).toBe('string')
})

it('过期版本、多注、临时偏好或无签名候选之后，不能自动回溯到更早一注', () => {
  const stale = { ...first, reference: { ...reference, generation: 2 } }
  for (const turn of [stale, { ...first, archived: { issue: '2026145', generation: 1 } },
    { ...first, reference: undefined }, { ...first, memory: '使用了偏好' },
    { ...first, ticket: null, tickets: [ticket, ticket], reference: undefined }]) {
    const thread = assistantContext([first, turn], issue, 1)
    expect(thread.implicit).toEqual([])
    expect(thread.available.size).toBe(1)
    expect(typeof routeAssistant(repeat, { ...initial, ...thread }).value).toBe('string')
    expect(ask(repeat, { ...initial, ...thread, selected: reference }).draft).toEqual(draft)
  }
  expect(assistantContext([first], issue, 2).available.size).toBe(0)
  expect(assistantContext([first], '2026147', 1).available.size).toBe(0)
})
