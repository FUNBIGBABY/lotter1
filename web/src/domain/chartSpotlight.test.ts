import { expect, it } from 'vitest'
import type { Turn } from '../features/AssistantChat'
import { countHits } from './chart'
import { localSpotlight, makeSpotlight, parseSpotlight, type SpotlightQuery } from './chartSpotlight'
import type { Draw } from './draw'
import { createHistory } from './picker'

const ticket = { reds: [1, 2, 3, 4, 8, 30], blue: 8 }
const all: Draw[] = Array.from({ length: 6 }, (_, i) => ({
  code: String(2026101 + i), previousCode: String(2026100 + i), date: '2026-10-0' + (i + 1),
  resultState: i === 2 ? 'review' : i === 3 ? 'pending' : 'verified', gapBefore: i === 4,
  reds: i === 4 ? [1, 2, 3, 4, 5, 8] : ticket.reds, blue: i === 4 ? 1 : ticket.blue,
}))
const stats = (rows: Draw[]) => {
  const { verified, counts } = countHits(rows)
  return { sample_size: verified, red_counts: counts.slice(0, 33), blue_counts: counts.slice(33) }
}
const statistics = stats(all.slice(1, 5))
const snapshot = { issue: '2026107', generation: 3 }
const draft = createHistory().present
const turn: Turn = {
  instruction: { action: 'ask', label: '帮我选一注', draft }, version: 1, simulated: false,
  range: '2026102 – 2026105', statistics, ticket, answer: '红球 32 次数最多。', historySnapshot: snapshot,
}
const batch = { ...turn, ticket: null, tickets: [ticket, { reds: [1, 2, 3, 4, 5, 31], blue: 13 }] }

it('免费查数沿用当时的球和样本，不借用之前的选号', () => {
  const source = { kind: 'frequency', rows: all.slice(1, 5), ball: { color: 'blue', number: 8 } } as const
  expect(localSpotlight({}, source, all)).toMatchObject({
    number: 8, color: 'blue', hits: 1, codes: ['2026102', '2026105'],
  })
  expect(localSpotlight({ color: 'red' }, source, all)).toContain('不同')
  expect(localSpotlight({}, source, all.map(row => ({ ...row })))).toContain('核对')
  expect(localSpotlight({ number: 30 }, { kind: 'overview', rows: all }, all)).toContain('指定')
})

function mark(text: string, source: Turn = turn, rows = all) {
  const query = parseSpotlight(text)
  if (!query) throw Error('没有识别高亮')
  return makeSpotlight(query, source, rows, snapshot.issue, snapshot.generation)
}

it.each<[string, SpotlightQuery]>([
  ['为什么选 30？在图上标出来', { explain: true, number: 30 }],
  ['麻烦在图上标出红球３０', { color: 'red', number: 30 }],
  ['请在走势图上标一下红球三十', { color: 'red', number: 30 }],
  ['在图上把 30 圈出来', { number: 30 }],
  ['第二注蓝球在图上高亮', { color: 'blue', position: 2 }],
  ['高亮第 2 注的 13 号', { number: 13, position: 2 }],
  ['在图上查看这注的蓝球', { color: 'blue' }],
])('只读高亮问法 %s', (text, query) => expect(parseSpotlight(text)).toEqual(query))

it.each(['放到图上', '我想把红球 30 放到图上', '为什么选30？', '生成一注，在图上高亮', '把高亮的蓝球换成05',
  '给我一注，在图上高亮', '另选两注，圈出来', '高亮红球30并改号',
  '高亮的红球不是08，是18', '请在图上锁定红球30', '只给号码', '看看红球30', '为什么图上的红球是30？'])(
  '保留原处理路径 %s', text => expect(parseSpotlight(text)).toBeUndefined())

it('仅高亮冻结范围内已核实的历史，跳过复核和待开奖，不改动原数据或采信模型的文字', () => {
  const original = structuredClone({ turn, all })
  expect(mark('为什么选 30？在图上标出来')).toEqual({
    color: 'red', number: 30, from: '2026102', to: '2026105', codes: ['2026102', '2026105'], hits: 1,
    label: expect.stringContaining('无法确认'),
  })
  expect(mark('高亮红球32')).toContain('没有')
  expect({ turn, all }).toEqual(original)
})

it('同号跨色独立复算，多注同色匹配不替用户选，明确注序后可省略蓝球号码', () => {
  expect(mark('高亮 08')).toContain('红蓝同号')
  expect(mark('高亮红球08')).toMatchObject({ hits: 2, color: 'red' })
  expect(mark('高亮蓝球08')).toMatchObject({ hits: 1, color: 'blue' })
  expect(mark('高亮红球01', batch)).toContain('第几注')
  expect(mark('第二注蓝球在图上高亮', batch)).toMatchObject({ hits: 0, number: 13, label: expect.stringContaining('第 2 注') })
  expect(mark('第二注高亮红球30', batch)).toContain('没有')
  expect(mark('高亮第三注蓝球', batch)).toContain('注序')
})

it.each(['高亮红球', '高亮红球 3 0', '高亮红球03、04', '在图上标出蓝球08和红球30', '高亮红球00',
  '高亮最近一次', '在图上标出三颗红球',
  '高亮蓝球17', '高亮 -1', '高亮红球34', '不要高亮红球30', '在图上标出近20期的红球30', '高亮第2组红球30',
  '在图上标出红球 30 https://example.org'])('歧义、其他范围或无效号码不猜测 %s', text => {
  expect(mark(text)).toEqual(expect.any(String))
})

it('锁定、保留和指定注序的必选条件均以当时规则为准，不推断偏好', () => {
  const query = '为什么选 30？在图上标出来'
  const selected = createHistory({ reds: [30], blue: null }).present
  expect(mark(query, { ...turn, instruction: { ...turn.instruction, action: 'complete', draft: selected } }))
    .toMatchObject({ label: expect.stringContaining('保留') })
  expect(mark(query, { ...turn, instruction: { ...turn.instruction, draft: { ...selected, locked: selected.pick } } }))
    .toMatchObject({ label: expect.stringContaining('锁定') })
  expect(mark(query, { ...turn, localRank: true })).toMatchObject({ label: expect.stringContaining('排序') })
  const rule = { kind: 'keep_red' as const, target: 2, values: [1], soft: false }
  const source = { ...batch, solveResult: { requests: 0, previous_issue: null, previous: null, fallback: false,
    met: [true], spec: { count: 2, rules: [rule] } } }
  expect(mark('第二注高亮红球01', source)).toMatchObject({ label: expect.stringContaining('保留') })
  expect(mark('第一注高亮红球01', source)).not.toMatchObject({ label: expect.stringContaining('保留') })
})

it('解释工具只回看签名原注，不把无号码的回答或正文数字当作候选', () => {
  const reference = { ...snapshot, answer: '原注', candidate: ticket, token: 'a'.repeat(64),
    from_issue: '2026102', to_issue: '2026105' }
  const source: Turn = { ...turn, ticket: null, instruction: { ...turn.instruction, follow: { reference } },
    toolResult: { task: 'explain_ticket', tools: ['get_ticket_facts'], ticket_ref: 'A', requests: 2, fallback: false } }
  expect(mark('高亮红球30', source)).toMatchObject({ hits: 1, number: 30 })
  expect(mark('高亮红球30', { ...source, toolResult: undefined })).toEqual(expect.any(String))
})

it('任一球计数、版本、范围或样本变化都要求重新确认', () => {
  const query: SpotlightQuery = { color: 'red', number: 30 }
  const check = (source?: Turn, rows = all) => makeSpotlight(query, source, rows, snapshot.issue, snapshot.generation)
  expect(check()).toEqual(expect.any(String))
  expect(check(turn, all.slice(2))).toContain('核对')
  expect(check(turn, all.map((row, i) => i === 1 ? { ...row, blue: 7 } : row))).toContain('核对')
  expect(check(turn, all.map((row, i) => i === 4 ? { ...row, resultState: undefined } : row))).toContain('核对')
  for (const change of [
    { archived: { ...snapshot, issue: '2026106', version: 1 } }, { historySnapshot: { ...snapshot, generation: 2 } },
    { bounds: { from: '2026101', to: '2026105' } }, { statistics: undefined }, { memory: '原偏好' },
    { range: '2026105 – 2026102' }, { ticket: { ...ticket, blue: 0 } },
  ]) expect(check({ ...turn, ...change })).toEqual(expect.any(String))
})

it('单时段历史工具仅沿用核验过的查询球、次数和样本，不接受替换球或跨时段猜测', () => {
  const statsOne = stats([all[1]])
  const history: NonNullable<Turn['historyResult']> = {
    query: { color: 'blue', metric: 'frequency', number: 8, baseline: null },
    recent: { from_issue: '2026102', to_issue: '2026102', verified: 1, skipped: 0, gaps: 0, comparable: 0,
      red_repeat: 0, blue_repeat: 0, suffix: 1, red_counts: statsOne.red_counts, blue_counts: statsOne.blue_counts,
      red_omissions: statsOne.red_counts.map(n => 1 - n), blue_omissions: statsOne.blue_counts.map(n => 1 - n), draws: [] },
    baseline: null, boundary_gap: false, tools: ['get_statistics'], requests: 2, fallback: false,
  }
  const source = { ...turn, ticket: null, historyResult: history, statistics: statsOne, range: '2026102 – 2026102' }
  expect(mark('在图上标一下', source)).toMatchObject({ color: 'blue', number: 8, hits: 1 })
  expect(mark('高亮蓝球03', source)).toContain('不同')
  expect(mark('高亮红球08', source)).toContain('不同')
  expect(mark('高亮蓝球08', { ...source, historyResult: { ...history, baseline: history.recent } })).toContain('时段')
  expect(mark('高亮蓝球08', { ...source, historyResult: { ...history, boundary_gap: true } })).toContain('核对')
})
