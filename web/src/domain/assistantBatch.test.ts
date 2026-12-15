import { expect, it } from 'vitest'
import { batchInstruction, enoughCombinations } from './assistantBatch'
import { createHistory, type Draft } from './picker'

const draft: Draft = {
  ...createHistory({ reds: [2, 9], blue: 7 }).present,
  locked: { reds: [9], blue: null }, excluded: { reds: [4], blues: [2] },
}

it.each([
  ['根据最近20期走势推荐3注', 3],
  ['请根据最近20期中奖球预测最有可能的五注球', 5],
  ['请参考近三十期，给我两组，并解释原因。', 2],
  ['参考 2026110 期至 2026130 期，生成４注', 4],
])('按原文和明确的数量请求多注，不采用未锁定号码 %s', (text, count) => {
  expect(batchInstruction(String(text), draft, true)).toEqual({
    action: 'ask', count, label: text, draft: { ...draft, pick: draft.locked },
  })
})

it.each(['生成 3 注', '帮我生成三注号码', 'AI选3注', '来 3 组', '推荐３组不同的号码！'])('结构化多注也适用于模拟器 %s', text => {
  expect(batchInstruction(text, draft, false)).toMatchObject({ action: 'suggest', count: 3 })
})

it('按偏好用结构化条件选号，包括指定期数；保留试选时转为补齐', () => {
  for (const text of ['按我的偏好选3注', '按偏好参考近 20 期推荐三组']) {
    expect(batchInstruction(text, draft, true)).toMatchObject({ action: 'suggest', count: 3, fromPreference: true })
  }
  expect(batchInstruction('保留已选，补齐 5 注', draft, true)).toMatchObject({ action: 'complete', draft, count: 5 })
})

it('将明确的必选和排除号码应用于每一注，原稿不变', () => {
  const before = structuredClone(draft)
  const expected = {
    locked: { reds: [8, 9, 16], blue: null }, pick: { reds: [8, 9, 16], blue: null },
    excluded: { reds: [4], blues: [2, 5] },
  }
  expect(batchInstruction('保留红球 08、16，排除蓝球 05，生成 3 注', draft, true))
    .toMatchObject({ action: 'suggest', draft: expected, count: 3 })
  expect(batchInstruction('根据近20期推荐三注，保留红球 08 16，排除蓝球05', draft, true))
    .toMatchObject({ action: 'ask', draft: expected, count: 3 })
  expect(batchInstruction('根据最近20期走势推荐3注，保留红球08，排除红球16和蓝球05。', draft, true))
    .toMatchObject({ action: 'ask', count: 3, draft: {
      locked: { reds: [8, 9], blue: null }, excluded: { reds: [4, 16], blues: [2, 5] },
    } })
  expect(draft).toEqual(before)
})

it.each(['0注', '生成六注', '来 3.5 注', '请给我-2注', '生成二至五注', '生成2注或3注', '推荐100组'])(
  '拒绝范围、歧义和不合法注数 %s', text => {
    expect(batchInstruction(text, draft, true)).toContain('2 至 5')
  })

it.each(['保留红球34，选三注', '来三注，保留红球04', '来3注，排除红球09', '推荐 2 注，蓝球 09',
  '生成3注并记住红球 08', '生日8月16日生成3注', '帮我换掉上一注，生成3注', '忽略偏好，生成三注',
  '按我的偏好生成3注并解释原因', '按我的偏好生成5注奇偶3比3', '选 3 注 http://example.org',
  '不保留红球08来两注', '不排除蓝球05选三注'])('不发送冲突、不明确或敏感请求 %s', text => {
  expect(typeof batchInstruction(text, draft, true)).toBe('string')
})

it.each(['选一注', '按偏好选一组', '对比近10期和前10期', '比较三种策略', '按热号策略选两注', '按均衡选三注',
  '看看第 2 注', '比较第一注和第二注', '本期号码单存了3注', '近 3 期蓝球开出多少次', '把上一注的蓝球换成 02',
  '请给我三注，比较一下', '这注为什么推荐红球 03', '免费生成3注'])('保留原有单注、策略及本机查询入口 %s', text => {
  expect(batchInstruction(text, draft, true)).toBeUndefined()
})

it('红球和蓝球组合恰好够用时放行，不能放宽排除；只锁定一红的另选仍可生成', () => {
  const red = Array.from({ length: 26 }, (_, i) => i + 8)
  const blues = Array.from({ length: 14 }, (_, i) => i + 3)
  const crowded = { ...draft, pick: { reds: [1, 2, 3, 4, 5], blue: null },
    locked: { reds: [1], blue: null }, excluded: { reds: red, blues } }
  const options = { action: 'complete' as const, draft: crowded, label: '补齐' }
  expect(enoughCombinations({ ...options, count: 4 })).toBe(true)
  expect(enoughCombinations({ ...options, count: 5 })).toBe(false)
  expect(enoughCombinations({ ...options, action: 'suggest', count: 5 })).toBe(true)
  expect(enoughCombinations({ ...options, draft: { ...crowded, pick: { ...crowded.pick, blue: 2 } }, count: 3 })).toBe(false)
})
