import type { Mark, Point } from '../domain/marks'
import type { components } from './api.generated'
import { decodeSheet, libraryFor } from './bookStore'
import { hasDatabase, NoLocalDatabase, transact } from './database'
import { decodeAnalysis } from './markStore'

type Api = components['schemas']
export type GuestRecords = {
  sourceId: string | null
  picks: Api['ImportPick'][]
  drafts: Omit<Api['ImportDraft'], 'mode'>[]
  favorites: Api['ImportFavorite'][]
  analyses: Api['ImportAnalysis'][]
}

function uuid(id: string) {
  if (typeof id !== 'string' || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) {
    throw new Error('本机记录标识无效')
  }
  return id
}

function point({ code, color, n }: Point) { return { code, color, n } }

function drawing(mark: Mark): Mark {
  let id = mark.id
  // Older browsers without randomUUID stored four unsigned 32-bit numbers.
  // Preserve all 128 bits, so every preview and retry uses the same ID.
  const parts = id.split('-')
  if (parts.length === 4 && parts.every(part => String(Number(part) >>> 0) === part)) {
    const hex = parts.map(part => Number(part).toString(16).padStart(8, '0')).join('')
    id = hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
  }
  const a = point(mark.a)
  return mark.kind === 'circle' ? { id: uuid(id), kind: 'circle', a }
    : { id: uuid(id), kind: 'line', a, b: point(mark.b) }
}

function grouped<K extends 'code' | 'target', T extends Record<K, string>>(headers: Set<string>, rows: T[], key: K) {
  const groups = new Map<string, T[]>()
  for (const row of rows) {
    const issue = row[key]
    if (!headers.has(issue)) throw new Error('本机记录缺少对应的期次')
    if (!groups.has(issue)) groups.set(issue, [])
    groups.get(issue)!.push(row)
  }
  return (issue: string) => groups.get(issue) ?? []
}

// One read-only snapshot, even if another tab is editing. Use the same decoders
// as the local workspace, then allow-list fields down to the individual points.
function snapshot(tx: IDBTransaction) {
  const visitor = tx.objectStore('meta').get('visitor')
  const sheets = tx.objectStore('sheets').getAll()
  const drafts = tx.objectStore('drafts').getAll()
  const picks = tx.objectStore('picks').getAll()
  const favorites = tx.objectStore('favorites').getAll()
  const analyses = tx.objectStore('analyses').getAll()
  const marks = tx.objectStore('marks').getAll()
  return {
    last: marks,
    apply(): GuestRecords {
      const library = libraryFor(visitor.result, favorites.result)
      const result: GuestRecords = {
        sourceId: uuid(visitor.result.sourceId), picks: [], drafts: [], analyses: [],
        favorites: library.favorites.map(({ id, name, reds, blue }) =>
          ({ id: uuid(id), value: { name, reds: [...reds], blue } })),
      }
      const codes = new Set(sheets.result.map(row => row.code))
      const draftRows = grouped(codes, drafts.result, 'code')
      const pickRows = grouped(codes, picks.result, 'code')
      for (const header of sheets.result) {
        const issue = header.code
        const book = decodeSheet(issue, { ...library, favorites: [] },
          { header, drafts: draftRows(issue), picks: pickRows(issue) })
        for (const { id, reds, blue, origin } of book.picks) {
          result.picks.push({ id: uuid(id), issue, reds: [...reds], blue, origin })
        }
        if (book.draft) {
          const { id, origin, pick, locked, excluded } = book.draft
          result.drafts.push({ id: uuid(id), issue, value: {
            origin,
            pick: { reds: [...pick.reds], blue: pick.blue },
            locked: { reds: [...locked.reds], blue: locked.blue },
            excluded: { reds: [...excluded.reds], blues: [...excluded.blues] },
          } })
        }
      }
      const markRows = grouped(new Set(analyses.result.map(row => row.target)), marks.result, 'target')
      for (const header of analyses.result) {
        const issue = header.target
        const analysis = decodeAnalysis(issue, header, markRows(issue))
        if (!analysis?.marks.length) continue
        const { startCode, endCode, connected } = analysis
        result.analyses.push({ issue, value: { startCode, endCode, connected, marks: analysis.marks.map(drawing) } })
      }
      return result
    },
  }
}

export async function readGuestRecords(): Promise<GuestRecords> {
  try {
    if (await hasDatabase()) {
      return await transact(['meta', 'sheets', 'drafts', 'picks', 'favorites', 'analyses', 'marks'],
        'readonly', snapshot, true)
    }
  } catch (error) {
    // A browser without indexedDB.databases() discovers an absent DB at open.
    if (!(error instanceof NoLocalDatabase)) throw error
  }
  return { sourceId: null, picks: [], drafts: [], favorites: [], analyses: [] }
}
