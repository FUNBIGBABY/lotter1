import { afterEach, describe, expect, it, vi } from 'vitest'
import { emptyBook, type Book } from '../domain/book'
import { createHistory } from '../domain/picker'
import { hasDatabase, transact } from './database'
import {
  acknowledgePastDraft, BookConflictError, copyPastDraft, discardPastDraft, readLocalSheets, readPastBooks,
} from './bookStore'

vi.mock('./database', () => ({ hasDatabase: vi.fn(), transact: vi.fn() }))

const stamp = { version: 5, schemaVersion: 1, updatedAt: 80 }
const visitor = { ...stamp, key: 'visitor', sourceId: 'local', count: 2 }
const oldCode = '2026143'
const code = '2027001'
const ticket = { reds: [1, 3, 5, 7, 8, 11], blue: 3 }
const picks = [{ ...ticket, id: 'entry', origin: 'manual' as const }]
const local = { sourceId: visitor.sourceId, version: stamp.version }
const previous = {
  ...emptyBook(oldCode), ...local, picks,
  draft: {
    id: 'old', ...createHistory({ reds: [2, 8], blue: null }, 'mixed').present,
    locked: { reds: [2], blue: null }, excluded: { reds: [5], blues: [1] },
  },
}
const target = {
  ...emptyBook(code), ...local, draft: { id: 'new', ...createHistory(ticket).present },
  favorites: [{ ...ticket, id: 'star', name: '保留' }], favoritesVersion: 5,
}

// Exercise the transaction callbacks with completed reads. Browser tests
// cover IndexedDB request ordering and actual commit/abort behavior.
function setup(oldDraft: NonNullable<Book['draft']> = previous.draft) {
  const headers = [
    { ...stamp, code: oldCode, count: 1, picksVersion: 2, draftId: oldDraft.id },
    { ...stamp, code: '2026144', count: 0, picksVersion: 1, draftId: null },
    { ...stamp, code, count: 0, picksVersion: 0, draftId: target.draft.id },
  ]
  const rows = [
    { ...stamp, code: oldCode, data: oldDraft },
    { ...stamp, code, data: target.draft },
  ]
  const writes = { put: vi.fn(), add: vi.fn(), delete: vi.fn() }
  const stores = {
    meta: { get: () => ({ result: visitor }) },
    sheets: {
      getAll: () => ({ result: headers }),
      get: (key: string) => ({ result: headers.find(h => h.code === key) }),
      put: writes.put,
    },
    drafts: {
      index: () => ({
        getAll: (key: unknown) => ({ result: typeof key === 'string' ? rows.filter(r => r.code === key) : rows }),
      }),
      delete: writes.delete, add: writes.add,
    },
    picks: { index: () => ({ getAll: () => ({
      result: [{ ...stamp, code: oldCode, version: 2, position: 0, data: picks[0] }],
    }) }) },
  }
  const tx = { objectStore: (name: keyof typeof stores) => stores[name] }
  vi.mocked(transact).mockImplementation(async (_, __, read) => read(tx as unknown as IDBTransaction).apply())
  vi.mocked(hasDatabase).mockResolvedValue(true)
  vi.stubGlobal('IDBKeyRange', { bound: vi.fn(() => ({})) })
  return { writes, headers }
}

afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

describe('跨期草稿与号码单', () => {
  it('只读页不依赖 API 窗口，不建库，旧记录缺少开奖日期时仍可查看', async () => {
    setup()
    vi.mocked(hasDatabase).mockResolvedValueOnce(false)
    await expect(readLocalSheets()).resolves.toEqual({ books: [], unreadable: 0 })
    expect(transact).not.toHaveBeenCalled()
    const { books, unreadable } = await readLocalSheets()
    expect(unreadable).toBe(0)
    expect(books.map(b => b.code)).toEqual([code, oldCode])
    expect(books[1].drawDate).toBeUndefined()
    expect(books[1].picks).toEqual(picks)
    expect(transact).toHaveBeenCalledWith(['meta', 'sheets', 'drafts', 'picks'], 'readonly', expect.any(Function), true)
  })

  it('只读页跳过损坏的单期，其他期仍能读取，常规读取继续严格校验', async () => {
    const { headers } = setup()
    headers[0].count++
    const { books, unreadable } = await readLocalSheets()
    expect(unreadable).toBe(1)
    expect(books.map(b => b.code)).toEqual([code])
    await expect(readPastBooks([oldCode])).rejects.toThrow()
  })

  it('新访客不建库，有记录时按请求顺序返回非空期，不读取收藏', async () => {
    setup()
    vi.mocked(hasDatabase).mockResolvedValueOnce(false)
    await expect(readPastBooks([oldCode])).resolves.toEqual([])
    expect(transact).not.toHaveBeenCalled()
    const books = await readPastBooks([code, '2026144', oldCode, oldCode])
    expect(books).toEqual([{ ...target, favorites: [], favoritesVersion: 0, acknowledged: false },
      { ...previous, acknowledged: false }])
    expect(transact).toHaveBeenCalledExactlyOnceWith(['meta', 'sheets', 'drafts', 'picks'], 'readonly', expect.any(Function), false)
  })

  it('只标记原草稿已处理，放弃时推进原期草稿版本并保留选注版本', async () => {
    const { writes, headers } = setup()
    expect((await readPastBooks([oldCode]))[0].acknowledged).toBe(false)
    await acknowledgePastDraft(previous)
    expect(writes.put).toHaveBeenCalledExactlyOnceWith({ ...headers[0], acknowledgedDraftId: 'old' })
    Object.assign(headers[0], writes.put.mock.calls[0][0])
    expect((await readPastBooks([oldCode]))[0].acknowledged).toBe(true)
    await expect(discardPastDraft(previous)).resolves.toBe(6)
    expect(writes.delete).toHaveBeenCalledExactlyOnceWith('old')
    expect(writes.put).toHaveBeenLastCalledWith(expect.objectContaining({
      code: oldCode, version: 6, draftId: null, count: 1, picksVersion: 2,
    }))
  })

  it('复制创建新标识，仅带号码和来源，替换目标草稿，保留收藏及原稿', async () => {
    const { writes, headers } = setup()
    const guard = vi.fn()
    const result = await copyPastDraft(previous, target, guard)
    expect(guard).toHaveBeenCalledOnce()
    expect(result.draft?.id).not.toBe('new')
    expect(result.draft?.id).not.toBe('old')
    expect(result).toEqual({
      ...target, version: 6,
      draft: { id: expect.any(String), ...createHistory(previous.draft.pick, 'mixed').present },
    })
    expect(writes.delete).toHaveBeenCalledExactlyOnceWith('new')
    expect(writes.add).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code, version: 6, data: result.draft }))
    expect(writes.put).toHaveBeenCalledWith({ ...headers[0], acknowledgedDraftId: 'old' })
  })

  it('满注复制到尚无本机记录的新期仍是草稿，正式区保持空白', async () => {
    const draft = { ...createHistory(ticket, 'random').present, id: 'old' }
    const { writes } = setup(draft)
    const empty = { ...emptyBook('2027002'), sourceId: visitor.sourceId }
    const result = await copyPastDraft({ ...previous, draft }, empty, vi.fn())
    expect(result.picks).toEqual([])
    expect(result.draft).toMatchObject({ pick: ticket, origin: 'random' })
    expect(writes.delete).not.toHaveBeenCalled()
    expect(writes.put).toHaveBeenCalledWith(expect.objectContaining({
      code: empty.code, version: 1, draftId: result.draft?.id, count: 0, picksVersion: 0,
    }))
  })

  it('来源、任一期版本或目标草稿标识冲突时，以及写前截止时均不改动记录', async () => {
    const { writes } = setup()
    const guard = vi.fn(() => { throw new Error('已截止') })
    await expect(copyPastDraft(previous, { ...target, version: 4 }, guard)).rejects.toThrow(BookConflictError)
    await expect(copyPastDraft({ ...previous, version: 4 }, target, guard)).rejects.toThrow(BookConflictError)
    await expect(copyPastDraft(previous, { ...target, draft: null }, guard)).rejects.toThrow(BookConflictError)
    await expect(discardPastDraft({ ...previous, sourceId: 'other' })).rejects.toThrow(BookConflictError)
    expect(guard).not.toHaveBeenCalled()
    await expect(copyPastDraft(previous, target, guard)).rejects.toThrow('已截止')
    for (const write of Object.values(writes)) expect(write).not.toHaveBeenCalled()
  })

  it('只设了排除规则的旧草稿不能清空新选号', async () => {
    const draft = { ...previous.draft, ...createHistory().present, excluded: { reds: [1], blues: [2] } }
    const { writes } = setup(draft)
    await expect(copyPastDraft({ ...previous, draft }, target, vi.fn())).rejects.toThrow('没有可复制的号码')
    for (const write of Object.values(writes)) expect(write).not.toHaveBeenCalled()
  })
})
