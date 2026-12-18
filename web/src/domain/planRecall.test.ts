import { expect, it } from 'vitest'
import { parseRecall, recallPlans, type RecallItem } from './planRecall'

function group(id: string, blue: number[], revision = 1, parent: number | null = null): RecallItem {
  return {
    plan: { set_id: id, revision, parent_revision: parent, ticket_ids: blue.map((_, i) => id + '-' + i) },
    tickets: blue.map(n => ({ reds: [1, 2, 3, 4, 5, 6], blue: n })),
    issue: '2026146', generation: 7, from: '2026126', to: '2026145', sampleSize: 20,
    restricted: false, avoidPrevious: false, answer: '当时的答复', label: '已生成',
  }
}

const first = { ...group('A', [5, 7, 11]), sampleSize: 10 }
const second = { ...group('B', [4, 8, 9]), avoidPrevious: true }
const edit = group('B', [4, 2, 9], 2, 1)
const branch = group('B', [4, 1, 9], 3, 1)
const thread = [first, second, edit, branch]
function ask(text: string, items = thread, selected?: RecallItem | null) {
  const query = parseRecall(text)
  expect(query, text).toBeDefined()
  return recallPlans(query!, items, selected)
}

it.each([
  ['刚才那组的第二注，原来蓝球是多少？', second, 2, 'blue'],
  ['第 １ 组第 ２ 注', first, 2, 'ticket'],
  ['第2组第3注第1版', second, 3, 'ticket'],
  ['第2组初版蓝球是多少', second, undefined, 'blue'],
  ['看一下第二组的最新版', branch, undefined, 'ticket'],
  ['第二组第二版的红球呢？', edit, undefined, 'red'],
  ['修改之前的版本', second, undefined, 'ticket'],
  ['原版', second, undefined, 'ticket'],
  ['最新', branch, undefined, 'ticket'],
  ['把最开始那组找出来。', first, undefined, 'ticket'],
  ['上一组的第一注', first, 1, 'ticket'],
  ['最新那组第二注', branch, 2, 'ticket'],
  ['刚才那组第二注最初的蓝球是啥？', second, 2, 'blue'],
  ['刚才那组第 2 注，原来的蓝色球是几号？', second, 2, 'blue'],
  ['上一次那组的最早版本', second, undefined, 'ticket'],
  ['上一注选了什么？', branch, undefined, 'ticket'],
  ['看看第 2 组 · 第 3 版 · 第 2 注', branch, 2, 'ticket'],
  ['之前避开上期的那组', second, undefined, 'ticket'],
  ['之前按近十期选的那组', first, undefined, 'ticket'],
  ['请找回第 2 组第 2 版的答复', edit, undefined, 'answer'],
  ['刚才那组的第二注的红球有哪些？', branch, 2, 'red'],
] as const)('按组、注和版本定位 %s', (text, item, position, field) => {
  expect(ask(text)).toEqual({ kind: 'match', item, position, field })
})

it.each(['之前那组', '之前的第二注蓝球是多少', '之前第2026146期那组', '之前的原版'])(
  '多个匹配先让人选择，每组只显示相符的版本 %s', text => {
    const result = ask(text)
    expect(result).toMatchObject({ kind: 'choices', items: [text.includes('原版') ? second : branch, first] })
    if (text.includes('第二注')) expect(result).toMatchObject({ field: 'blue', position: 2 })
  })

it('仅取最近三个匹配，同时保留创建时的组号，翻页不混淆编辑和生成', () => {
  const items = [first, second, group('C', [4]), group('D', [4]), edit]
  expect(ask('之前那组', items)).toMatchObject({ kind: 'choices', items: [edit, items[3], items[2]] })
  expect(ask('第2组', items)).toMatchObject({ kind: 'match', item: edit })
  expect(ask('第3组', items)).toMatchObject({ kind: 'match', item: items[2] })
})

it('位置随显示顺序变化，回看原版使用同一个 ticket_id', () => {
  const rearranged = { ...edit, tickets: [edit.tickets[1], edit.tickets[0], edit.tickets[2]],
    plan: { ...edit.plan, ticket_ids: ['B-1', 'B-0', 'B-2'] } }
  const items = [first, second, rearranged]
  expect(ask('刚才那组的第二注，原来蓝球是多少？', items)).toMatchObject({
    kind: 'match', item: second, position: 1, field: 'blue',
  })
  expect(ask('第二组的第一版第二注', items)).toMatchObject({ kind: 'match', item: second, position: 2 })
  expect(items).toEqual([first, second, rearranged])
})

it('点选与文字冲突时先澄清，点选的相对版本按父关联回看', () => {
  expect(ask('第一组', thread, branch)).toMatchObject({ kind: 'choices', items: [branch, first] })
  expect(ask('第二组第二版', thread, branch)).toMatchObject({ kind: 'choices', items: [branch, edit] })
  expect(ask('修改前的版本', thread, branch)).toMatchObject({ kind: 'match', item: second })
  expect(ask('最新', thread, second)).toMatchObject({ kind: 'match', item: branch })
  expect(ask('之前那组', thread, first)).toMatchObject({ kind: 'match', item: first })
  expect(ask('第二注', thread, null)).toMatchObject({ kind: 'notice', message: expect.stringContaining('取消') })
  expect(ask('第1组的第二注', thread, null)).toMatchObject({ kind: 'match', item: first, position: 2 })
})

it('匹配只使用当前记录，不读失效或其他会话点选的卡片', () => {
  expect(ask('第二注', [first], second)).toMatchObject({ kind: 'notice' })
  expect(ask('第二注', [first], { ...first, plan: { ...first.plan, ticket_ids: ['other'] } })).toMatchObject({ kind: 'notice' })
  expect(ask('第二注', [first], { ...first, answer: '另一个页面' })).toMatchObject({ kind: 'match', item: first })
  expect(ask('刚才那组第二注', [])).toMatchObject({ kind: 'notice' })
})

it('偏好派生的卡片不参与找回，未指定其他组时不能自动沿用上一组', () => {
  const gated = { ...second, restricted: true }
  for (const text of ['之前那组', '最新那组', '第二组', '刚才那组第二注', '之前避开上期的那组']) {
    expect(ask(text, [first, gated])).toEqual({ kind: 'notice', message: expect.stringContaining('偏好') })
  }
  expect(ask('第一组', [first, gated])).toMatchObject({ kind: 'match', item: first })
})

it.each(['第一组第0注', '第-1组', '第1.5注', '第0版', '第1组第2组', '第二注第二注', '第12组',
  '最新那组的第4注', '第一组第2版', '第4版', '之前按近30期选的那组', '之前第2026143期那组'])(
  '不存在或有歧义的序号不降级为最近结果 %s', text => {
    expect(ask(text)).toMatchObject({ kind: 'notice' })
  })

it('没有对应的祖先不能解析成别的组，已有顺序和原对象不被修改', () => {
  expect(ask('第一组修改前的蓝球')).toMatchObject({ kind: 'notice' })
  expect(ask('修改前的版本', [first, branch])).toMatchObject({ kind: 'notice' })
  const before = structuredClone(thread)
  expect(ask('第1组')).toMatchObject({ kind: 'match', item: first })
  expect(ask('刚才那组')).toMatchObject({ kind: 'match', item: branch })
  expect(thread).toEqual(before)
})

it.each(['我刚才的原话是什么？', '刚才我问了什么？', '你还记得我刚才输入了什么吗'])(
  '没有原文时不会把答复当作用户原话 %s', text => {
    expect(ask(text)).toEqual({ kind: 'notice', message: expect.stringContaining('原文') })
  })

it('单纯问刚才的回答不会把最近一张选号卡说成最后一次答复', () => {
  expect(ask('刚才你给我的答复是什么？')).toMatchObject({ kind: 'notice', message: expect.stringContaining('方案') })
  expect(ask('刚才那组的答复')).toMatchObject({ kind: 'match', item: branch, field: 'answer' })
})

it.each([
  '根据最近20期帮我选一注', '避开上期给我一注', '给我一注，避开上期。为什么这么选？', '再来一组',
  '上期蓝球是多少？', '第2026146期蓝球是多少', '最近20期出现最多的蓝球是什么号码？', '之前20期的红球走势',
  '上一注在近50期内出现了几次', '我刚才生成的号码有历史重合吗', '刚才那组有几注？',
  '第一注与第二注查重', '已存第一注的红球是多少', '查一下号码单第一注', '比较第一注和第二注',
  '上一注为什么选了蓝球？', '之前那组的选号理由是什么', '刚才的回答再详细解释一下', '为什么这么选？',
  '把刚才的蓝球换成07，其他不变', '只改第2注蓝球为09', '修改第1组的第1注', '恢复到原版', '撤销',
  '记住之前那组的红球', '用上次方法再选', '按之前的思路再选一期', '保留上一注的红球，换掉蓝球',
  '请取近20期次数最多的6红1蓝', '给我一组', '请解释这注', '这组历史开过吗',
  '第一组帮我分析一下', '刚才那组的和值是多少？', '以前的偏好是什么？', '双色球可以买几注？',
])('其他意图沿用既有处理 %s', text => {
  expect(parseRecall(text)).toBeUndefined()
})
