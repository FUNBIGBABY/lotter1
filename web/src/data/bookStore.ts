import { emptyBook, newId, validateBook, validateLibrary, type Book, type Entry, type Favorite, type Library } from '../domain/book'
import { createHistory } from '../domain/picker'
import { hasDatabase, transact } from './database'

export class BookConflictError extends Error {
  constructor() {
    super('其他页面已修改选号记录')
    this.name = 'BookConflictError'
  }
}

type Stamp = { schemaVersion: number; version: number; updatedAt: number }
type Visitor = Stamp & { key: 'visitor'; sourceId: string; count: number }
type Header = Stamp & {
  code: string
  count: number
  picksVersion: number
  draftId: string | null
  acknowledgedDraftId?: string
  drawDate?: string
}
type StoredDraft = Stamp & { code: string; data: NonNullable<Book['draft']> }
type Row<T> = Stamp & { position: number; data: T }
type StoredEntry = Row<Entry> & { code: string }
type StoredSheet = {
  header?: Header
  drafts: StoredDraft[]
  picks: StoredEntry[]
}
type StoredBook = StoredSheet & {
  visitor: Visitor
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

function visitorSource(visitor: Visitor): string {
  if (!visitor || visitor.key !== 'visitor' || !validStamp(visitor)
    || typeof visitor.sourceId !== 'string' || !visitor.sourceId.trim()) throw new Error('本机来源记录无效')
  return visitor.sourceId
}

export function libraryFor(visitor: Visitor, rows: Row<Favorite>[]): Library {
  const library = { sourceId: visitorSource(visitor), favoritesVersion: visitor.version,
    favorites: ordered(rows, visitor.version, visitor.count) }
  validateLibrary(library)
  return library
}

export function decodeSheet(code: string, library: Library, { header, drafts, picks }: StoredSheet): Book {
  if (picks.some(row => row.code !== code)) throw new Error('选注与期次不匹配')
  const book = {
    code, version: header?.version ?? 0,
    draft: draftFor(code, header, drafts),
    picks: ordered(picks, header?.picksVersion ?? 0, header?.count ?? 0),
    ...library,
  }
  validateBook(book)
  return book
}

export function decodeBook(code: string, data: StoredBook): Book {
  return decodeSheet(code, libraryFor(data.visitor, data.favorites), data)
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

export type PastBook = Book & { acknowledged: boolean; drawDate?: string }
type LocalSheets = { books: PastBook[]; unreadable: number }

// A history window can contain 100 codes. Use three bounded scans, even when
// only a few issues have records. Keep the caller's order, including gaps.
export async function readPastBooks(codes: readonly string[]): Promise<PastBook[]> {
  if (!codes.length || !await hasDatabase()) return []
  return (await loadSheets(new Set(codes))).books
}

// Recovery needs no schedule or API. Never create or migrate a database in this view.
export async function readLocalSheets(): Promise<LocalSheets> {
  if (!await hasDatabase()) return { books: [], unreadable: 0 }
  return loadSheets(null)
}

function loadSheets(requested: Set<string> | null): Promise<LocalSheets> {
  const sorted = requested && [...requested].sort()
  const range = sorted ? IDBKeyRange.bound(sorted[0], sorted[sorted.length - 1]) : undefined
  return transact(['meta', 'sheets', 'drafts', 'picks'], 'readonly', tx => {
    const visitor = tx.objectStore('meta').get('visitor')
    const headers = tx.objectStore('sheets').getAll(range)
    const drafts = tx.objectStore('drafts').index('code').getAll(range)
    const picks = tx.objectStore('picks').index('code').getAll(range)
    return {
      last: picks,
      apply() {
        const library = { sourceId: visitorSource(visitor.result), favoritesVersion: 0, favorites: [] }
        const sheets = new Map<string, StoredSheet>()
        function sheetFor(code: string): StoredSheet {
          const saved = sheets.get(code)
          if (saved) return saved
          const sheet = { drafts: [], picks: [] }
          sheets.set(code, sheet)
          return sheet
        }
        for (const header of headers.result) if (!requested || requested.has(header.code)) sheetFor(header.code).header = header
        for (const row of drafts.result) if (!requested || requested.has(row.code)) sheetFor(row.code).drafts.push(row)
        for (const row of picks.result) if (!requested || requested.has(row.code)) sheetFor(row.code).picks.push(row)
        const books: PastBook[] = []
        let unreadable = 0
        for (const code of requested ?? [...sheets.keys()].sort().reverse()) {
          const sheet = sheets.get(code)
          if (!sheet) continue
          try {
            const book = decodeSheet(code, library, sheet)
            const acknowledged = !!book.draft && sheet.header?.acknowledgedDraftId === book.draft.id
            if (book.draft || book.picks.length) books.push({ ...book, acknowledged, drawDate: sheet.header?.drawDate })
          } catch (error) {
            if (requested) throw error
            unreadable++
          }
        }
        return { books, unreadable }
      },
    }
  }, requested === null)
}

// Check the expected version of each draft in the same transaction that
// will act on it. Copy from storage so an edited in-memory object cannot leak in.
function inspectDraft(tx: IDBTransaction, book: Book) {
  const header = tx.objectStore('sheets').get(book.code)
  const rows = tx.objectStore('drafts').index('code').getAll(book.code)
  return {
    last: rows,
    check(source: string) {
      const saved: Header | undefined = header.result
      if (book.sourceId !== source || (saved?.version ?? 0) !== book.version ||
        (saved?.draftId ?? null) !== (book.draft?.id ?? null)) throw new BookConflictError()
      const draft = draftFor(book.code, saved, rows.result)
      validateBook({ ...emptyBook(book.code), draft })
      return { saved, draft }
    },
  }
}

function updatePastDraft<T>(book: Book,
  apply: (tx: IDBTransaction, header: Header, draft: NonNullable<Book['draft']>) => T): Promise<T> {
  return transact(['meta', 'sheets', 'drafts'], 'readwrite', tx => {
    const visitor = tx.objectStore('meta').get('visitor')
    const current = inspectDraft(tx, book)
    return {
      last: current.last,
      apply() {
        const { saved, draft } = current.check(visitorSource(visitor.result))
        if (!saved || !draft) throw new BookConflictError()
        return apply(tx, saved, draft)
      },
    }
  })
}

export function acknowledgePastDraft(book: Book): Promise<void> {
  return updatePastDraft(book, (tx, header, draft) => {
    tx.objectStore('sheets').put({ ...header, acknowledgedDraftId: draft.id })
  })
}

export function discardPastDraft(book: Book): Promise<number> {
  return updatePastDraft(book, (tx, header, draft) => {
    const stamp = nextStamp(header.version, book.version)
    tx.objectStore('drafts').delete(draft.id)
    tx.objectStore('sheets').put({
      ...stamp, code: book.code, draftId: null, count: header.count, picksVersion: header.picksVersion,
      drawDate: header.drawDate,
    })
    return stamp.version
  })
}

export async function copyPastDraft(previous: Book, target: Book, guard: () => void): Promise<Book> {
  if (previous.code === target.code) throw new Error('不能复制到同一期')
  return transact(['meta', 'sheets', 'drafts'], 'readwrite', tx => {
    const visitor = tx.objectStore('meta').get('visitor')
    const from = inspectDraft(tx, previous)
    const to = inspectDraft(tx, target)
    return {
      last: to.last,
      apply() {
        const source = visitorSource(visitor.result)
        const old = from.check(source)
        const current = to.check(source)
        if (!old.saved || !old.draft) throw new BookConflictError()
        const { pick, origin } = old.draft
        if (!pick.reds.length && !pick.blue) throw new Error('原草稿没有可复制的号码')
        const stamp = nextStamp(current.saved?.version ?? 0, target.version)
        const draft = { id: newId(), ...createHistory(pick, origin).present }
        const result = { ...target, version: stamp.version, draft }
        validateBook(result)
        guard()
        const drafts = tx.objectStore('drafts')
        const sheets = tx.objectStore('sheets')
        if (current.draft) drafts.delete(current.draft.id)
        drafts.add({ ...stamp, code: target.code, data: draft })
        sheets.put({
          ...stamp, code: target.code, draftId: draft.id,
          drawDate: current.saved?.drawDate,
          count: current.saved?.count ?? 0, picksVersion: current.saved?.picksVersion ?? 0,
        })
        sheets.put({ ...old.saved, acknowledgedDraftId: old.draft.id })
        return result
      },
    }
  })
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
// Sheet changes atomically replace the entries and retain any unconfirmed main draft.
export async function writeBook(book: Book, scope: 'draft' | 'sheet' | 'favorites',
  checkWindow?: () => void, drawDate?: string): Promise<number> {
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
          drawDate: picks && drawDate ? drawDate : current?.drawDate,
          count: picks ? book.picks.length : count,
          picksVersion: picks ? stamp.version : picksVersion,
        })
        return stamp.version
      },
    }
  })
}
