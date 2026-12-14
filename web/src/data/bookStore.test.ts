import { describe, expect, it } from 'vitest'
import { emptyBook } from '../domain/book'
import { createHistory } from '../domain/picker'
import { decodeBook, readBook, writeBook } from './bookStore'

const code = '2026143'
const entry = { id: 'z', origin: 'manual', reds: [1, 5, 8, 15, 23, 30], blue: 8 } as const
const other = { ...entry, id: 'a', blue: 9 }
const favorite = { id: 'f', name: '常用', reds: [...entry.reds], blue: 8 }
const draft = { id: 'd', ...createHistory({ reds: [8], blue: null }).present }
const stamp = { schemaVersion: 1, version: 3, updatedAt: 100 }
const visitor = { ...stamp, key: 'visitor', sourceId: 'local', version: 1, count: 1 } as const
const header = { ...stamp, code, version: 4, count: 2, picksVersion: 3, draftId: draft.id }
const first = { ...stamp, code, position: 0, data: entry }
const second = { ...stamp, code, position: 1, data: other }
const scratch = { ...stamp, code, version: 4, data: draft }
const saved = { ...stamp, version: 1, position: 0, data: favorite }
const stored = { visitor, header, drafts: [scratch], picks: [second, first], favorites: [saved] }

describe('本机选号记录', () => {
  it('按确认顺序还原，单独保存草稿不改变选注与收藏版本', () => {
    expect(decodeBook(code, stored)).toEqual({
      code, sourceId: 'local', version: 4, favoritesVersion: 1, draft, picks: [entry, other], favorites: [favorite],
    })
  })

  it('其他期仅共享收藏，已清空的本期和收藏仍保留各自版本', () => {
    const next = '2026144'
    expect(decodeBook(next, { visitor, drafts: [], picks: [], favorites: [saved] })).toEqual({
      ...emptyBook(next), sourceId: 'local', favoritesVersion: 1, favorites: [favorite],
    })
    expect(decodeBook(code, {
      header: { ...header, count: 0, draftId: null }, visitor: { ...visitor, count: 0 },
      drafts: [], picks: [], favorites: [],
    })).toEqual({ ...emptyBook(code), sourceId: 'local', version: 4, favoritesVersion: 1 })
  })

  it('草稿缺失、错期、标识不匹配或版本过期时拒绝恢复', () => {
    for (const drafts of [[], [scratch, scratch], [{ ...scratch, code: '2026142' }],
      [{ ...scratch, version: 3 }], [{ ...scratch, data: { ...draft, id: 'stale' } }]]) {
      expect(() => decodeBook(code, { ...stored, drafts })).toThrow()
    }
    expect(() => decodeBook(code, { ...stored, header: undefined })).toThrow()
    expect(() => decodeBook(code, { ...stored, header: { ...header, schemaVersion: 2 } })).toThrow()
  })

  it('不把散落、错序、未来版本或号码非法的选注当作可覆盖的空单', () => {
    for (const picks of [[first], [first, { ...second, position: 0 }], [first, { ...second, version: 7 }],
      [first, { ...second, code: '2026142' }], [first, { ...second, data: { ...other, blue: 17 } }]]) {
      expect(() => decodeBook(code, { ...stored, picks })).toThrow()
    }
    expect(() => decodeBook(code, { ...stored, header: undefined, drafts: [] })).toThrow()
  })

  it('收藏验证本机来源、数量、版本和名称', () => {
    expect(() => decodeBook(code, { ...stored, visitor: { ...visitor, sourceId: '' } })).toThrow()
    expect(() => decodeBook(code, { ...stored, favorites: [] })).toThrow()
    expect(() => decodeBook(code, { ...stored, favorites: [{ ...saved, version: 2 }] })).toThrow()
    expect(() => decodeBook(code, { ...stored, favorites: [{ ...saved, data: { ...favorite, name: '' } }] })).toThrow()
  })

  it('写入前校验号码，浏览器不支持本机存储时不能假报成功', async () => {
    await expect(writeBook({ ...emptyBook(code), picks: [{ ...entry, blue: 17 }] }, 'sheet')).rejects.toThrow('无效')
    await expect(readBook(code)).rejects.toThrow('不支持本机存储')
    await expect(writeBook(emptyBook(code), 'draft')).rejects.toThrow('不支持本机存储')
  })
})
