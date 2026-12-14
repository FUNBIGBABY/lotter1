import { emptyBook, validateBook, validateLibrary, type Book, type Entry, type Favorite, type Library } from '../domain/book'
import { transact } from './database'

export class BookConflictError extends Error {
  constructor() {
    super('其他页面已修改选号记录')
    this.name = 'BookConflictError'
  }
}

type Stamp = { schemaVersion: number; version: number; updatedAt: number }
type Visitor = Stamp & { key: 'visitor'; sourceId: string; count: number }
type Header = Stamp & { code: string; count: number; picksVersion: number; draftId: string | null }
type StoredDraft = Stamp & { code: string; data: NonNullable<Book['draft']> }
type Row<T> = Stamp & { position: number; data: T }
type StoredEntry = Row<Entry> & { code: string }
type StoredBook = {
  visitor: Visitor
  header?: Header
  drafts: StoredDraft[]
  picks: StoredEntry[]
  favorites: Row<Favorite>[]
}

function validStamp(record: Stamp) {
  return record.schemaVersion === 1 && Number.isSafeInteger(record.version) && record.version >= 0
    && Number.isSafeInteger(record.updatedAt) && record.updatedAt >= 0
}

function draftFor(code: string, header: Header | undefined, rows: StoredDraft[]) {
  if (!header && !rows.length) return null
  if (!header || !validStamp(header) || !header.version || header.code !== code
    || !Number.isSafeInteger(header.count) || header.count < 0
    || !Number.isSafeInteger(header.picksVersion) || header.picksVersion > header.version
    || header.picksVersion < 0 || (header.count && !header.picksVersion)
    || rows.length !== (header.draftId === null ? 0 : 1)) throw new Error('本期选号记录不完整')
  if (!rows.length) return null
  const [row] = rows
  if (!validStamp(row) || row.code !== code || row.version !== header.version
    || row.data.id !== header.draftId) throw new Error('草稿与期次不匹配')
  return row.data
}

function ordered<T>(rows: Row<T>[], version: number, count: number): T[] {
  if (rows.length !== count || (count > 0 && version === 0)) throw new Error('本机号码记录不完整')
  return [...rows].sort((a, b) => a.position - b.position).map((row, index) => {
    if (!validStamp(row) || row.position !== index || row.version !== version) throw new Error('号码顺序或版本不匹配')
    return row.data
  })
}

function libraryFor(visitor: Visitor, rows: Row<Favorite>[]): Library {
  if (!visitor || visitor.key !== 'visitor' || !validStamp(visitor)
    || typeof visitor.sourceId !== 'string' || !visitor.sourceId.trim()) throw new Error('本机来源记录无效')
  const library = { sourceId: visitor.sourceId, favoritesVersion: visitor.version,
    favorites: ordered(rows, visitor.version, visitor.count) }
  validateLibrary(library)
  return library
}

export function decodeBook(code: string, { visitor, header, drafts, picks, favorites }: StoredBook): Book {
  if (picks.some(row => row.code !== code)) throw new Error('选注与期次不匹配')
  const book = {
    code, version: header?.version ?? 0,
    draft: draftFor(code, header, drafts),
    picks: ordered(picks, header?.picksVersion ?? 0, header?.count ?? 0),
    ...libraryFor(visitor, favorites),
  }
  validateBook(book)
  return book
}

export function readBook(code: string): Promise<Book> {
  return transact(['meta', 'sheets', 'drafts', 'picks', 'favorites'], 'readonly', tx => {
    const visitor = tx.objectStore('meta').get('visitor')
    const header = tx.objectStore('sheets').get(code)
    const drafts = tx.objectStore('drafts').index('code').getAll(code)
    const picks = tx.objectStore('picks').index('code').getAll(code)
    const favorites = tx.objectStore('favorites').getAll()
    return {
      last: favorites,
      apply: () => decodeBook(code, {
        visitor: visitor.result, header: header.result, drafts: drafts.result,
        picks: picks.result, favorites: favorites.result,
      }),
    }
  })
}

function nextStamp(version: number, expected: number): Stamp {
  if (version !== expected) throw new BookConflictError()
  if (!Number.isSafeInteger(version + 1)) throw new Error('记录版本超出范围')
  return { schemaVersion: 1, version: version + 1, updatedAt: Date.now() }
}

// A trial has no issue key. Explicitly opening the library only reads these two stores.
export function readFavorites(): Promise<Library> {
  return transact(['meta', 'favorites'], 'readonly', tx => {
    const visitor = tx.objectStore('meta').get('visitor')
    const rows = tx.objectStore('favorites').getAll()
    return { last: rows, apply: () => libraryFor(visitor.result, rows.result) }
  })
}

export function writeFavorites(book: Library) {
  validateLibrary(book)
  return transact(['meta', 'favorites'], 'readwrite', tx => {
    const meta = tx.objectStore('meta')
    const favorites = tx.objectStore('favorites')
    const visitor = meta.get('visitor')
    const rows = favorites.getAll()
    return {
      last: rows,
      apply() {
        const previous = libraryFor(visitor.result, rows.result)
        if (previous.sourceId !== book.sourceId) throw new BookConflictError()
        const stamp = nextStamp(visitor.result.version, book.favoritesVersion)
        meta.put({ ...visitor.result, ...stamp, count: book.favorites.length })
        previous.favorites.forEach(item => favorites.delete(item.id))
        book.favorites.forEach((data, position) => favorites.add({ ...stamp, position, data }))
        return stamp.version
      },
    }
  })
}

// Draft changes advance the issue version without rewriting the confirmed entries.
// Sheet changes atomically replace the ordered entries and consume only this draft.
export async function writeBook(book: Book, scope: 'draft' | 'sheet' | 'favorites',
  checkWindow?: () => void): Promise<number> {
  validateBook(book)
  if (scope === 'favorites') return writeFavorites(book)
  const { code, draft } = book
  const stores = scope === 'sheet' ? ['meta', 'sheets', 'drafts', 'picks'] : ['meta', 'sheets', 'drafts']
  return transact(stores, 'readwrite', tx => {
    const visitor = tx.objectStore('meta').get('visitor')
    const sheets = tx.objectStore('sheets')
    const drafts = tx.objectStore('drafts')
    const picks = scope === 'sheet' ? tx.objectStore('picks') : null
    const header = sheets.get(code)
    const savedDrafts = drafts.index('code').getAll(code)
    const savedPicks = picks?.index('code').getAll(code)
    return {
      last: savedPicks ?? savedDrafts,
      apply() {
        if (!book.sourceId || visitor.result?.sourceId !== book.sourceId) throw new BookConflictError()
        const current: Header | undefined = header.result
        const previous = draftFor(code, current, savedDrafts.result)
        const stamp = nextStamp(current?.version ?? 0, book.version)
        const count = current?.count ?? 0
        const picksVersion = current?.picksVersion ?? 0
        const entries = savedPicks ? ordered<Entry>(savedPicks.result, picksVersion, count) : []
        validateBook({ ...emptyBook(code), draft: previous, picks: entries })
        if (picks) checkWindow?.()
        if (previous) drafts.delete(previous.id)
        if (draft) drafts.add({ ...stamp, code, data: draft })
        if (picks) {
          // add, not put, prevents a colliding ID from overwriting another issue.
          entries.forEach(entry => picks.delete(entry.id))
          book.picks.forEach((data, position) => picks.add({ ...stamp, code, position, data }))
        }
        sheets.put({
          ...stamp, code, draftId: draft?.id ?? null,
          count: picks ? book.picks.length : count,
          picksVersion: picks ? stamp.version : picksVersion,
        })
        return stamp.version
      },
    }
  })
}
