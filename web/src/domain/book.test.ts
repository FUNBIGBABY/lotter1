import { describe, expect, it } from 'vitest'
import { apply, createHistory } from './picker'
import { emptyBook, saveCandidate, saveEntry, saveFavorite, validateBook, type Book } from './book'

const first = { reds: [1, 5, 8, 15, 23, 30], blue: 8 }
const draft = { ...createHistory(first).present, id: 'draft-1' }
const book = { ...emptyBook('2026143'), draft }

function successful(result: Book | string) {
  if (typeof result === 'string') throw new Error(result)
  validateBook(result)
  return result
}

describe('本机号码单和草稿', () => {
  it('A08 只确认候选，手选原稿和规则不动，候选副本独立且不可重复加入', () => {
    const original = {
      ...draft, pick: { reds: [1, 5, 8], blue: null }, locked: { reds: [5], blue: null },
      excluded: { reds: [11], blues: [9] },
    }
    const candidate = createHistory(first, 'ai').present
    const confirmed = successful(saveCandidate({ ...book, draft: original }, candidate))
    expect(confirmed.picks[0]).toMatchObject({ ...first, origin: 'ai' })
    expect(confirmed.picks[0].reds).not.toBe(candidate.pick.reds)
    expect(confirmed.draft).toBe(original)
    expect(saveCandidate(confirmed, candidate)).toContain('已在本期')
    expect(saveCandidate(confirmed, { ...candidate, pick: original.pick })).toContain('还需选择')
    expect(saveCandidate(confirmed, { ...candidate, locked: { reds: [11], blue: null } })).toContain('规则有误')
    expect(confirmed.draft).toBe(original)
    expect(confirmed.picks).toHaveLength(1)
  })

  it('A08 填入主行的 AI 号码可以恢复为草稿，改号变混合，撤销与原样确认保留来源', () => {
    const history = createHistory(first, 'ai')
    const filled = { ...book, draft: { ...history.present, id: 'main' } }
    validateBook(structuredClone(filled))
    const locked = apply(history, { type: 'ball', mode: 'lock', color: 'red', n: 8 }).history
    expect(locked.present.origin).toBe('ai')
    const edited = apply(locked, { type: 'ball', mode: 'pick', color: 'blue', n: 2 }).history
    expect(successful(saveCandidate(book, edited.present)).picks[0].origin).toBe('mixed')
    const restored = apply(edited, { type: 'undo' }).history
    const confirmed = successful(saveEntry(filled, restored.present))
    expect(confirmed.draft).toBeNull()
    expect(confirmed.picks[0].origin).toBe('ai')
  })

  it('确认一注生成独立副本，清空草稿，原试选快照保持不变', () => {
    const added = successful(saveEntry(book, draft))
    expect(added.draft).toBeNull()
    expect(added.picks[0].id).not.toBe(draft.id)
    expect(added.picks[0].reds).not.toBe(draft.pick.reds)
    expect(added.picks[0]).toMatchObject({ ...first, origin: 'manual' })
    expect(book.draft).toBe(draft)
    expect(book.picks).toHaveLength(0)
    expect(saveEntry(added, createHistory({ reds: [5], blue: null }).present)).toContain('5 个红球')
  })

  it('修改只替换指定 ID 的选注，忽略自身查重，保留顺序和未确认草稿', () => {
    const added = successful(saveEntry(book, draft))
    const second = { ...draft, pick: { ...first, blue: 9 } }
    const two = { ...successful(saveEntry(added, second)), draft }
    const id = two.picks[0].id
    expect(saveEntry(two, second, id)).toContain('已在本期')
    expect(saveEntry(two, draft, 'missing')).toContain('找不到')
    expect(successful(saveEntry(two, draft, id))).toEqual(two)
    const changed = successful(saveEntry(two, { pick: { ...first, blue: 10 }, origin: 'mixed' }, id))
    expect(changed.picks[0]).toMatchObject({ id, blue: 10 })
    expect(changed.picks[1]).toBe(two.picks[1])
    expect(changed.draft).toBe(two.draft)
  })

  it('同期只对正式选注去重，草稿和不同名称的收藏可以使用相同的组合', () => {
    const added = successful(saveEntry(book, draft))
    const reversed = { ...first, reds: [...first.reds].reverse() }
    expect(saveEntry(added, { pick: reversed, origin: 'random' })).toBe('这组号码已在本期号码单中')
    const duplicate = { ...added.picks[0], id: 'duplicate', origin: 'random' as const }
    expect(() => validateBook({ ...added, picks: [...added.picks, duplicate] })).toThrow('本机选号记录无效')
    const saved = successful(saveFavorite({ ...added, draft }, '周二', first))
    const more = successful(saveFavorite(saved, '周四', reversed))
    expect(more.favorites.map(item => item.name)).toEqual(['周二', '周四'])
    expect(more.draft).toBe(draft)
    expect(successful(saveEntry(emptyBook('2026144'), draft)).picks[0]).toMatchObject(first)
  })

  it('收藏命名去除空白，允许独立修改名称和号码，调用后修改草稿不污染原值', () => {
    const added = successful(saveEntry(book, draft))
    const saved = successful(saveFavorite(added, '  常用  ', added.picks[0]))
    const favorite = saved.favorites[0]
    expect(favorite.name).toBe('常用')
    expect(favorite.reds).not.toBe(added.picks[0].reds)
    const copy = createHistory(favorite)
    const updated = apply(copy, { type: 'ball', mode: 'pick', color: 'blue', n: 3 }).history
    expect(favorite.blue).toBe(8)
    const edited = successful(saveFavorite(saved, '周末', updated.present.pick, favorite.id))
    expect(edited.favorites).toEqual([{ ...favorite, name: '周末', blue: 3 }])
    expect(edited.picks[0].blue).toBe(8)
    expect(edited.draft).toBeNull()
    expect(saveFavorite(saved, '  ', first)).toContain('名称')
    expect(saveFavorite(saved, '周末', first, 'missing')).toContain('找不到')
  })

  it('来源随补齐、手改、撤销和重置规则同步变化', () => {
    const random = apply(createHistory(), { type: 'random' }, () => 0).history
    expect(random.present.origin).toBe('random')
    const mixed = apply(random, { type: 'ball', mode: 'pick', color: 'blue', n: 2 }).history
    expect(mixed.present.origin).toBe('mixed')
    expect(apply(mixed, { type: 'undo' }).history.present.origin).toBe('random')
    const locked = apply(mixed, { type: 'ball', mode: 'lock', color: 'red', n: 2 }).history
    expect(apply(locked, { type: 'resetRules' }).history.present.origin).toBe('mixed')
    expect(apply(locked, { type: 'clear' }).history.present.origin).toBe('manual')
    const half = createHistory({ reds: [5], blue: null })
    expect(apply(half, { type: 'random' }).history.present.origin).toBe('mixed')
  })

  it('拒绝锁定了未选球、排除了已选球、不可满足或号码无效的历史草稿', () => {
    for (const invalid of [
      { ...draft, locked: { reds: [2], blue: null } },
      { ...draft, locked: { reds: [], blue: 3 } },
      { ...draft, excluded: { reds: [5], blues: [] } },
      { ...draft, excluded: { reds: [], blues: [8] } },
      { ...draft, excluded: { reds: [], blues: Array.from({ length: 16 }, (_, i) => i + 1) } },
      { ...draft, pick: { reds: [1, 1], blue: null } },
      { ...draft, pick: { reds: [5, 1], blue: null } },
      { ...draft, pick: { reds: [], blue: 17 } },
    ]) expect(() => validateBook({ ...book, draft: invalid })).toThrow()
    expect(() => validateBook({ ...book, draft: { ...draft, excluded: { reds: [4], blues: [9] } } })).not.toThrow()
  })
})
