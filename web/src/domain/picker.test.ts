import { describe, expect, it, vi } from 'vitest'
import { complete, empty, type Color } from './chart'
import { apply, createHistory, type Action, type History, type Mode } from './picker'

const ball = (mode: Mode, color: Color, n: number): Action => ({ type: 'ball', mode, color, n })
const pick = (n: number, color: Color = 'red') => ball('pick', color, n)
const lock = (n: number, color: Color = 'red') => ball('lock', color, n)
const exclude = (n: number, color: Color = 'red') => ball('exclude', color, n)
const random = { type: 'random' } as const
const undo = { type: 'undo' } as const
const redo = { type: 'redo' } as const
const full = { reds: [1, 2, 3, 4, 5, 6], blue: 1 }

function edit(history: History, ...actions: Action[]) {
  return actions.reduce((previous, action) => {
    const step = apply(previous, action, () => 0)
    expect(step.error).toBeUndefined()
    return step.history
  }, history)
}

function blocked(history: History, action: Action, message: string) {
  const result = apply(history, action)
  expect(result.history).toBe(history)
  expect(result.error).toContain(message)
}

describe('选号与限制', () => {
  it('红蓝独立，红球升序排列，蓝球可替换或取消', () => {
    const s = edit(createHistory(), pick(8, 'blue'), pick(8))
    expect(edit(s, pick(2)).present.pick.reds).toEqual([2, 8])
    expect(edit(s, pick(8)).present.pick).toEqual({ reds: [], blue: 8 })
    expect(edit(s, pick(8, 'blue')).present.pick).toEqual({ reds: [8], blue: null })
    expect(edit(s, pick(9, 'blue')).present.pick.blue).toBe(9)
    expect(s.present.pick).toEqual({ reds: [8], blue: 8 })
  })

  it('拒绝越界、小数、第七红球和静默替换已选蓝球', () => {
    const h = createHistory(full)
    for (const action of [pick(34), pick(0, 'blue'), lock(17, 'blue'), exclude(1.5)]) {
      blocked(h, action, '超出')
    }
    blocked(h, pick(7), '选满')
    blocked(h, lock(7), '选满')
    blocked(h, lock(8, 'blue'), '先取消')
  })

  it('锁定后禁止手动删改和排除，解锁保留原选择', () => {
    const h = edit(createHistory(full), lock(1), lock(1, 'blue'))
    for (const action of [pick(1), pick(1, 'blue'), pick(8, 'blue'), lock(2, 'blue'), exclude(1)]) {
      blocked(h, action, '锁定')
    }
    const unlocked = edit(h, lock(1), lock(1, 'blue'))
    expect(unlocked.present.locked).toEqual(empty)
    expect(unlocked.present.pick).toEqual(full)
    blocked(unlocked, exclude(1, 'blue'), '先取消')
  })

  it('排除只影响同色同号，解除前禁止手选和锁定', () => {
    const h = edit(createHistory(), exclude(8), lock(8, 'blue'), exclude(3, 'blue'), lock(3))
    blocked(h, pick(8), '已排除')
    blocked(h, lock(8), '已排除')
    expect(edit(h, exclude(8), pick(8)).present.pick).toEqual({ reds: [3, 8], blue: 8 })
  })

  it('最多排除 27 个红球和 15 个蓝球，唯一组合可补齐但不能换一注', () => {
    const h = edit(createHistory(),
      ...Array.from({ length: 27 }, (_, i) => exclude(i + 1)),
      ...Array.from({ length: 15 }, (_, i) => exclude(i + 1, 'blue')))
    blocked(h, exclude(28), '6 个')
    blocked(h, exclude(16, 'blue'), '1 个')
    const only = edit(h, random)
    expect(only.present.pick).toEqual({ reds: [28, 29, 30, 31, 32, 33], blue: 16 })
    blocked(only, random, '只有一种')
    expect(edit(only, exclude(1, 'blue'), random).present.pick.blue).toBe(1)
  })
})

describe('约束随机与历史', () => {
  it('A05 锁住红蓝 08、排除红 16，补齐再换一注，撤销和重做复现确切组合', () => {
    const h = edit(createHistory(), lock(8), lock(8, 'blue'), exclude(16), pick(33))
    const first = edit(h, random)
    const second = edit(first, random)
    expect(first.present.pick.reds).toContain(33)
    expect(second.present.pick).not.toEqual(first.present.pick)
    for (const { present } of [first, second]) {
      expect(complete(present.pick)).toBe(true)
      expect(present.pick.reds).toContain(8)
      expect(present.pick.blue).toBe(8)
      expect(present.pick.reds).not.toContain(16)
    }
    const rng = vi.fn()
    const previous = apply(second, undo, rng).history
    expect(previous.present).toEqual(first.present)
    expect(apply(previous, redo, rng).history.present).toEqual(second.present)
    expect(rng).not.toHaveBeenCalled()
  })

  it('补齐保留已有红蓝，生成升序、无重复且符合所有限制的号码', () => {
    const h = edit(createHistory({ reds: [33, 5], blue: 7 }), exclude(4), exclude(6))
    for (let i = 0; i < 100; i++) {
      const { pick } = apply(h, random, () => i / 100).history.present
      expect(complete(pick)).toBe(true)
      expect(pick.blue).toBe(7)
      expect(pick.reds).toEqual(expect.arrayContaining([5, 33]))
      expect(pick.reds.every((n, j) => n > (pick.reds[j - 1] ?? 0) && n <= 33 && n !== 4 && n !== 6)).toBe(true)
    }
  })

  it('随机区间的两个端点均合法', () => {
    const h = createHistory()
    expect(edit(h, random).present.pick).toEqual(full)
    const last = apply(h, random, () => 1 - Number.EPSILON).history
    expect(last.present.pick).toEqual({ reds: [28, 29, 30, 31, 32, 33], blue: 16 })
  })

  it('穷举小候选池，保证换号恰好覆盖全部其他合法组合', () => {
    const h = edit(createHistory(full), lock(2), lock(4), lock(5), lock(6),
      ...Array.from({ length: 25 }, (_, i) => exclude(i + 9)),
      ...Array.from({ length: 13 }, (_, i) => exclude(i + 4, 'blue')))
    // Two free red slots from {1,3,7,8}, three blue choices, minus the original.
    const alternatives = new Set<string>()
    for (let i = 0; i < 17; i++) {
      const next = apply(h, random, () => (i + 0.5) / 17).history.present.pick
      expect(next).not.toEqual(full)
      expect(next.reds).toEqual(expect.arrayContaining([2, 4, 5, 6]))
      expect(next.reds.every((n, j) => n > (next.reds[j - 1] ?? 0) && n <= 8)).toBe(true)
      expect([1, 2, 3]).toContain(next.blue)
      alternatives.add(JSON.stringify(next))
    }
    expect(alternatives.size).toBe(17)
  })

  it('全部锁定后无法换一注，解锁蓝球后仅换蓝球', () => {
    const h = edit(createHistory(full), ...full.reds.map(n => lock(n)), lock(1, 'blue'))
    blocked(h, random, '只有一种')
    expect(edit(h, lock(1, 'blue'), random).present.pick).toEqual({ reds: full.reds, blue: 2 })
  })

  it('清空和解除限制均可撤销，失败操作不清除重做，新编辑会清除', () => {
    const h = edit(createHistory(), lock(9), exclude(11, 'blue'))
    const reset = edit(h, { type: 'resetRules' })
    expect(reset.present).toEqual(createHistory(h.present.pick).present)
    expect(edit(reset, undo).present).toEqual(h.present)
    const cleared = edit(h, { type: 'clear' })
    expect(cleared.present).toEqual(createHistory().present)
    const previous = edit(cleared, undo)
    expect(previous.present).toEqual(h.present)
    blocked(previous, pick(9), '已锁定')
    expect(edit(previous, redo).present).toEqual(cleared.present)
    const branch = edit(previous, lock(9))
    expect(edit(branch, redo)).toBe(branch)
  })

  it('空操作不产生历史，最多保留 100 步', () => {
    const h = createHistory()
    expect(edit(h, undo, redo, { type: 'resetRules' }, { type: 'clear' })).toBe(h)
    const changed = edit(h, ...Array.from({ length: 101 }, () => pick(1)))
    expect(changed.past).toHaveLength(100)
  })
})
