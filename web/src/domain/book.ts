import type { Selection } from './chart'
import { originLabels, type Draft, type Origin } from './picker'
import { containsTicket, ticketKey, toTicket, type Ticket } from './tickets'

export type Entry = Ticket & { id: string; origin: Origin }
export type Favorite = Ticket & { id: string; name: string }
export type Library = {
  sourceId: string | null
  favoritesVersion: number
  favorites: readonly Favorite[]
}
export type Book = Library & {
  code: string
  version: number
  draft: (Draft & { id: string }) | null
  picks: readonly Entry[]
}

export function emptyBook(code: string): Book {
  return { code, sourceId: null, version: 0, favoritesVersion: 0, draft: null, picks: [], favorites: [] }
}

export function newId() {
  if (crypto.randomUUID) return crypto.randomUUID()
  // Some local network previews lack randomUUID outside a secure context.
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  return Array.from(bytes, (b, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') +
    b.toString(16).padStart(2, '0')).join('')
}

export const maxName = 24
export const hasDraft = (d: Draft) => !!(d.pick.reds.length || d.pick.blue || d.excluded.reds.length || d.excluded.blues.length)
const validOrigin = (s: unknown) => typeof s === 'string' && Object.hasOwn(originLabels, s)

export function saveEntry(book: Book, { pick, origin }: Pick<Draft, 'pick' | 'origin'>, editId?: string): Book | string {
  const ticket = toTicket(pick)
  if (!ticket) {
    const missing = [pick.reds.length < 6 && (6 - pick.reds.length) + ' 个红球', !pick.blue && '1 个蓝球']
    return missing.some(Boolean) ? '还需选择 ' + missing.filter(Boolean).join('和 ') : '号码格式有误'
  }
  const others = editId ? book.picks.filter(p => p.id !== editId) : book.picks
  if (editId && others.length === book.picks.length) return '找不到要修改的号码'
  if (containsTicket({ ...book, picks: others }, book.code, ticket)) return '这组号码已在本期号码单中'
  if (editId) {
    const picks = book.picks.map(p => p.id !== editId ? p : { id: p.id, origin, ...ticket })
    return { ...book, picks }
  }
  return { ...book, picks: [...book.picks, { ...ticket, id: newId(), origin }], draft: null }
}

// A candidate has its own scratch row. Only confirming the main row consumes the stored draft.
export function saveCandidate(book: Book, candidate: Draft): Book | string {
  if (!validDraft(candidate)) return '候选号码或规则有误'
  const next = saveEntry(book, candidate)
  return typeof next === 'string' ? next : { ...next, draft: book.draft }
}

export function saveFavorite<T extends Library>(book: T, name: string, pick: Selection, editId?: string): T | string {
  const ticket = toTicket(pick)
  if (!ticket) return '请先选满 6 个红球和 1 个蓝球'
  if (!name.trim() || name.trim().length > maxName) return '请输入 1 至 ' + maxName + ' 个字的收藏名称'
  const favorite = { id: editId ?? newId(), name: name.trim(), ...ticket }
  if (editId && !book.favorites.some(f => f.id === editId)) return '找不到要修改的收藏'
  const favorites = editId ? book.favorites.map(f => f.id === editId ? favorite : f) : [...book.favorites, favorite]
  return { ...book, favorites }
}

function sorted(values: readonly number[], max: number, limit: number) {
  if (!Array.isArray(values) || values.length > limit) return false
  let previous = 0
  for (const n of values) {
    if (!Number.isInteger(n) || n <= previous || n > max) return false
    previous = n
  }
  return true
}

function validSelection({ reds, blue }: Selection) {
  return sorted(reds, 33, 6) && (blue === null || (Number.isInteger(blue) && blue > 0 && blue <= 16))
}

export function validDraft(d: Draft) {
  const { pick, locked, excluded } = d
  return validOrigin(d.origin) && validSelection(pick) && validSelection(locked)
    && sorted(excluded.reds, 33, 27) && sorted(excluded.blues, 16, 15)
    && locked.reds.every(n => pick.reds.includes(n)) && (locked.blue === null || locked.blue === pick.blue)
    && !pick.reds.some(n => excluded.reds.includes(n)) && !excluded.blues.some(n => n === pick.blue)
}

function validId(ids: Set<string>, id: string) {
  if (typeof id !== 'string' || !id.trim() || ids.has(id)) return false
  ids.add(id)
  return true
}

export function validateLibrary({ favorites, favoritesVersion }: Library, ids = new Set<string>()) {
  if (!Number.isSafeInteger(favoritesVersion) || favoritesVersion < 0 || !Array.isArray(favorites)
    || !favorites.every(f => validId(ids, f.id) && sorted(f.reds, 33, 6) && toTicket(f)
      && typeof f.name === 'string' && !!f.name.trim() && f.name.length <= maxName)) {
    throw new Error('本机常用号码无效')
  }
}

// Validate stored data before it can be used as a draft or included in a new transaction.
export function validateBook(book: Book) {
  const { code, version, draft, picks } = book
  const ids = new Set<string>()
  const confirmed = new Set<string>()
  const validRow = (r: Entry) => {
    if (!validId(ids, r.id) || !sorted(r.reds, 33, 6)) return false
    const key = ticketKey(r)
    if (key === null || confirmed.has(key)) return false
    confirmed.add(key)
    return true
  }
  if (typeof code !== 'string' || !/^\d+$/.test(code)
    || !Number.isSafeInteger(version) || version < 0
    || !(draft === null || (validId(ids, draft.id) && validDraft(draft) && hasDraft(draft)))
    || !Array.isArray(picks)
    || !picks.every(p => validRow(p) && validOrigin(p.origin))) throw new Error('本机选号记录无效')
  validateLibrary(book, ids)
}
