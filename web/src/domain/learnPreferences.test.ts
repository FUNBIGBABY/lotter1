import { describe, expect, it } from 'vitest'
import { learnPreferences } from './learnPreferences'
import { updatePreferences, type Preference } from './preferences'

const first = { reds: [1, 2, 3, 4, 5, 8], blue: 8 }
const second = { reds: [8, 16, 21, 22, 23, 24], blue: 8 }
const third = { reds: [8, 16, 28, 29, 30, 33], blue: 16 }
const red = (num: number, count: number) => ({ preference: { color: 'red', num, choice: 'like' }, count })
const blue = (num: number, count: number) => ({ preference: { color: 'blue', num, choice: 'like' }, count })

describe('L06 从本期个人号码单学习喜欢的号码', () => {
  it('排除不完整和越界号码，相同七球按一注计算，不修改原始顺序', () => {
    const reversed = { ...first, reds: [...first.reds].reverse() }
    expect(learnPreferences([], [])).toEqual({ sample: 0, suggestions: [] })
    expect(learnPreferences([reversed, first, { ...first, blue: 0 }, { ...first, reds: [8] },
      { ...first, reds: [8, 8, 9, 10, 11, 12] }], [])).toEqual({ sample: 1, suggestions: [] })
    expect(reversed.reds).toEqual([8, 5, 4, 3, 2, 1])
  })

  it('同色至少两次才建议，红蓝同号各自计数，频次优先', () => {
    expect(learnPreferences([first, second, third], [])).toEqual({
      sample: 3, suggestions: [red(8, 3), red(16, 2), blue(8, 2)],
    })
    expect(learnPreferences([first, { reds: [6, 7, 9, 10, 11, 12], blue: 5 }], []).suggestions).toEqual([])
  })

  it('不同蓝球算不同注，同次数按号码排序，最多三红一蓝', () => {
    const tickets = [first, { ...first, blue: 16 }, third, second]
    const expected = [red(8, 4), red(1, 2), red(2, 2), blue(8, 2)]
    expect(learnPreferences(tickets, []).suggestions).toEqual(expected)
    expect(learnPreferences(tickets.reverse(), []).suggestions).toEqual(expected)
  })

  it('跳过所有已有设置并补足名额，单独保存勾选的喜欢，不带次数', () => {
    const items: Preference[] = [
      { color: 'red', num: 1, choice: 'keep' },
      { color: 'red', num: 2, choice: 'like' },
      { color: 'blue', num: 8, choice: 'exclude' },
    ]
    const { suggestions } = learnPreferences([first, { ...first, blue: 16 }, third, second], items)
    expect(suggestions).toEqual([red(8, 4), red(3, 2), red(4, 2), blue(16, 2)])
    expect(updatePreferences(items, [suggestions[0].preference])).toEqual([
      items[0], items[1], { color: 'red', num: 8, choice: 'like' }, items[2],
    ])
    expect(items).toHaveLength(3)
  })
})
