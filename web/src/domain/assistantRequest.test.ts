import { expect, it } from 'vitest'
import { previewHistory } from '../data/preview'
import { singlePickInstruction } from './assistantBatch'
import { assistantContext } from './assistantContext'
import { routeAssistant } from './assistantIntent'
import { localOnly, queryDelta, readRequest } from './assistantRequest'
import { applyBallClauses, ballClauses } from './ballClauses'
import { liveQuestionRows } from './liveAnalysis'
import { createHistory } from './picker'
it('一个条件已被识别时，第二个未绑定的号码仍须确认', () => {
  for (const amount of ['一注', '三注']) {
    for (const extra of ['蓝球还有12', '红球09到14', '红球03、04怎么处理', '剩下的看06']) {
      for (const order of [['排除蓝球05', extra], [extra, '排除蓝球05']]) {
        const text = '参考近18期给我' + amount + '，' + order.join('，')
        expect(typeof routeAssistant(text, ctx).value, text).toBe('string')
      }
    }
  }
  expect(typeof routeAssistant('来一注，红球09和14', ctx).value).toBe('string')
  expect(routeAssistant('近18期给我一注，排除蓝球05', ctx).value)
    .toMatchObject({ draft: { excluded: { blues: [5] } } })
})

const all = previewHistory.map(row => ({ ...row, resultState: 'verified' as const }))
const draft = createHistory({ reds: [17], blue: 9 }).present
const tools = { previousCode: all.at(-1)!.code }
const ctx = { live: true, deepseek: true, all, history: all.slice(-10), saved: [], draft,
  ...assistantContext([], '2026142', 1), tools, solver: tools }

it.each([7, 13, 25])('变换顺序、表达与标点，%i 期仍是依据，动作决定交付', n => {
  const window = '参考近' + n + '期走势'
  for (const verb of ['帮我挑一注', '推荐号码', '生成一组号码']) {
    for (const text of [window + '，' + verb, verb + '；' + window, window + '\n' + verb]) {
      const route = routeAssistant(text, ctx)
      if (route.kind !== 'instruction' || typeof route.value === 'string') throw Error(text)
      expect(route.value, text).toMatchObject({ action: 'ask', label: text })
      // The dedicated generation tool already guarantees a single candidate.
      if (route.value.tool) expect(route.value.tool.task, text).toBe('generate_ticket')
      else expect(route.value.expectedOutput, text).toBe('ticket')
      expect(liveQuestionRows(text, ctx.history, all, undefined, true)).toEqual(all.slice(-n))
    }
  }
  for (const text of ['请解释近' + n + '期的走势，不要生成号码', '无需推荐号码。请解释近' + n + '期的走势']) {
    expect(routeAssistant(text, ctx), text).toMatchObject({ kind: 'instruction',
      value: { action: 'ask', expectedOutput: 'analysis', draft: createHistory().present } })
  }
})

it.each(['别交给外部服务回答', '不要用模型', '禁止将问题传出去', '请勿往外发', '不希望联网', '请勿发送', '无需付费', '离线'])(
  '外发否定优先于选号、分析和工具 %s', policy => {
    for (const action of ['分析走势', '给我两注', '避开上期挑一注', '参考近12期配一注', '给我三注，每注三奇三偶']) {
      for (const text of [policy + '，' + action, action + '；' + policy]) {
        expect(localOnly(text)).toBe(true)
        const route = routeAssistant(text, ctx)
        if (route.kind === 'instruction' && typeof route.value !== 'string') {
          expect(route.value.solve, text).toBeDefined()
          expect(route.value.localOnly, text).toBe(true)
        }
      }
    }
  })

it('号码限制、回答风格和外发权限相互独立', () => {
  for (const part of ['不要连号', '不用解释', '别带红球03', '不要蓝球15']) {
    expect(readRequest('请用AI选一注，' + part)).toMatchObject({ generate: true, localOnly: false })
  }
  expect(readRequest('分别选号')).toMatchObject({ declined: false })
})

it.each(['不要', '不需要', '请勿', '禁止', '无需', '别'])('否定运算先于号码提取 %s', no => {
  for (const operation of ['保留', '留下', '排除', '锁定']) {
    for (const clause of [no + operation + '红球14', no + '把蓝球06' + operation]) {
      expect(typeof ballClauses(clause), clause).toBe('string')
      expect(typeof routeAssistant('给我一注，' + clause, ctx).value, clause).toBe('string')
    }
  }
})

it('同一组条件允许调序和动词后置，冲突与顺序无关', () => {
  for (const first of ['红球09、14保留', '保留红球09和14']) {
    for (const second of ['蓝球06不要', '排除蓝球06', '排除红球09']) {
      for (const order of [[first, second], [second, first]]) {
        const parsed = ballClauses(order.join(','))
        if (typeof parsed === 'string') throw Error(parsed)
        const value = applyBallClauses(createHistory().present, parsed.rules)
        if (second.includes('红')) expect(typeof value).toBe('string')
        else expect(value).toMatchObject({ pick: { reds: [9, 14] }, excluded: { blues: [6] } })
      }
    }
  }
})

it.each(['和值95到105', '跨度在 12 至 28 之间', '和值不超过98', '跨度至少19'])(
  '形态条件与球号共存时按同一套单位解析 %s', measure => {
    const prompt = '帮我选一注，红球3个奇数3个偶数，' + measure
    expect(singlePickInstruction(prompt, draft, true)).toBeUndefined()
    expect(singlePickInstruction(prompt + '，保留红球12', draft, true))
      .toMatchObject({ draft: { locked: { reds: [12] } } })
    expect(typeof singlePickInstruction(prompt + '，保留红球12，蓝球09到14', draft, true)).toBe('string')
  })

it('追问对比范围可同时变更颜色和期数，新任务不能被当作追问', () => {
  const route = routeAssistant('对比近8期和前8期红球', ctx)
  if (route.kind !== 'comparison' || typeof route.value === 'string') throw Error('对比未建立')
  const recent = { periods: route.value }
  for (const text of ['换成近12期蓝球06呢', '蓝球06，改成近12期']) {
    expect(routeAssistant(text, { ...ctx, recent })).toMatchObject({ kind: 'comparison', value: {
      color: 'blue', number: 6, recent: { size: 12 }, baseline: { size: 12 }, adjacent: true } })
  }
  expect(queryDelta('近12期蓝球06，给我一注')).toBeUndefined()
  expect(queryDelta('改成近10期或近20期')).toBeUndefined()
})
