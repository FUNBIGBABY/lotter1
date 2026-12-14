import { afterEach, describe, expect, it, vi } from 'vitest'
import { hasDatabase, NoLocalDatabase, transact } from './database'
import { readGuestRecords } from './guestRecords'

vi.mock('./database', async importOriginal => ({
  ...await importOriginal<typeof import('./database')>(), hasDatabase: vi.fn(), transact: vi.fn(),
}))

const code = '2026142'
const target = '2026143'
const stamp = { schemaVersion: 1, version: 2, updatedAt: 1 }
const sourceId: string = crypto.randomUUID()
const ticket = { reds: [1, 5, 8, 15, 23, 30], blue: 8 }
const first = { ...ticket, id: crypto.randomUUID(), origin: 'manual' }
const second = { ...first, id: crypto.randomUUID(), blue: 3 }
const draftId = crypto.randomUUID()
const value = {
  origin: 'mixed', pick: { reds: [5], blue: null }, locked: { reds: [5], blue: null },
  excluded: { reds: [9], blues: [1] },
}
const favorite = { ...ticket, name: '常用' }
const favoriteId = crypto.randomUUID()
const view = { startCode: code, endCode: code, connected: true }
const point = { code, color: 'red', n: 5 }
const line = { id: crypto.randomUUID(), kind: 'line', a: point, b: { code: target, color: 'blue', n: 6 } }
const legacy = { id: '4294967295-1-2-0', kind: 'circle', a: point }

function setup() {
  const visitor = { ...stamp, key: 'visitor', sourceId, count: 1 }
  const rows = {
    sheets: [
      { ...stamp, code, count: 2, picksVersion: 2, draftId: null },
      { ...stamp, code: target, count: 0, picksVersion: 0, draftId },
    ],
    picks: [
      { ...stamp, code, position: 1, data: second },
      { ...stamp, code, position: 0, data: { ...first, extra: '本机' } },
    ],
    drafts: [{ ...stamp, code: target, data: { ...value, id: draftId, pick: { ...value.pick, extra: true } } }],
    favorites: [{ ...stamp, position: 0, data: { ...favorite, id: favoriteId, extra: true } }],
    analyses: [{ ...stamp, target, ...view, count: 2, snapshot: [
      { code, previousCode: null, date: '2026-12-10', ...ticket },
    ] }],
    marks: [
      { ...stamp, target, position: 1, mark: legacy },
      { ...stamp, target, position: 0, mark: { ...line, a: { ...point, extra: true } } },
    ],
  }
  const get = vi.fn(() => ({ result: visitor }))
  const tx = { objectStore: (name: keyof typeof rows | 'meta') =>
    name === 'meta' ? { get } : { getAll: () => ({ result: rows[name] }) } }
  vi.mocked(hasDatabase).mockResolvedValue(true)
  vi.mocked(transact).mockImplementation(async (_, __, read) => read(tx as unknown as IDBTransaction).apply())
  return { visitor, rows, get }
}

afterEach(() => { vi.resetAllMocks() })

describe('本机导入预览', () => {
  it('主行中采用的 AI 草稿与已确认 AI 选注保留来源，不导入聊天字段', async () => {
    const { rows } = setup()
    Object.assign(rows.picks[1].data, { origin: 'ai', message: '本次指令' })
    Object.assign(rows.drafts[0].data, { origin: 'ai', pick: ticket, message: '本次指令' })
    const result = await readGuestRecords()
    expect(result.picks[0]).toEqual({ ...first, issue: code, origin: 'ai' })
    expect(result.drafts[0].value).toEqual({ ...value, origin: 'ai', pick: ticket })
  })

  it('无库不新建，浏览器不支持列出数据库时也能识别空记录', async () => {
    const empty = { sourceId: null, picks: [], drafts: [], favorites: [], analyses: [] }
    vi.mocked(hasDatabase).mockResolvedValueOnce(false)
    await expect(readGuestRecords()).resolves.toEqual(empty)
    expect(transact).not.toHaveBeenCalled()
    vi.mocked(hasDatabase).mockResolvedValue(true)
    vi.mocked(transact).mockRejectedValueOnce(new NoLocalDatabase())
    await expect(readGuestRecords()).resolves.toEqual(empty)
    vi.mocked(transact).mockRejectedValueOnce(new Error('存储不可用'))
    await expect(readGuestRecords()).rejects.toThrow('存储不可用')
  })

  it('单次只读快照保留期号、顺序和规则，排除回放、历史快照与额外字段', async () => {
    const { rows, get } = setup()
    const records = await readGuestRecords()
    expect(transact).toHaveBeenCalledExactlyOnceWith(
      ['meta', 'sheets', 'drafts', 'picks', 'favorites', 'analyses', 'marks'], 'readonly', expect.any(Function), true)
    expect(get).toHaveBeenCalledExactlyOnceWith('visitor')
    expect(records).toEqual({
      sourceId, picks: [{ ...first, issue: code }, { ...second, issue: code }],
      drafts: [{ id: draftId, issue: target, value }],
      favorites: [{ id: favoriteId, value: favorite }],
      analyses: [{ issue: target, value: { ...view, marks: [
        line, { ...legacy, id: 'ffffffff-0000-0001-0000-000200000000' },
      ] } }],
    })
    expect(rows.marks[0].mark.id).toBe(legacy.id)
    expect(JSON.stringify(await readGuestRecords())).toBe(JSON.stringify(records))
    rows.drafts[0].data.pick.reds = [5, 6]
    expect(await readGuestRecords()).not.toEqual(records)
  })

  it('仅有分析也能读取稳定的来源标识，擦空后不列出该期', async () => {
    const { rows, visitor } = setup()
    rows.sheets = []
    rows.picks = []
    rows.drafts = []
    rows.favorites = []
    visitor.count = 0
    expect(await readGuestRecords()).toMatchObject({ sourceId, analyses: [{ issue: target }] })
    rows.marks = []
    rows.analyses[0].count = 0
    expect(await readGuestRecords()).toEqual({ sourceId, picks: [], drafts: [], favorites: [], analyses: [] })
  })

  it.each([
    ['来源标识', () => { setup().visitor.sourceId = '' }],
    ['孤立选注', () => { setup().rows.picks[0].code = '2027001' }],
    ['未知来源', () => { setup().rows.drafts[0].data.origin = 'toString' }],
    ['缺失草稿', () => { setup().rows.drafts = [] }],
    ['收藏版本', () => { setup().rows.favorites[0].version++ }],
    ['标记标识', () => { setup().rows.marks[1].mark.id = '4294967296-1-2-0' }],
    ['缺失分析', () => { setup().rows.analyses = [] }],
  ] as const)('%s异常时拒绝生成误导性预览', async (_, corrupt) => {
    corrupt()
    await expect(readGuestRecords()).rejects.toThrow()
  })
})
