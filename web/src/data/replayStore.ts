import { newId, validDraft } from '../domain/book'
import { isMark, type Mark, type Point } from '../domain/marks'
import type { Draft } from '../domain/picker'
import type { ReplayWindow } from './replayApi'
import { live } from '../trialModes'

export type ReplayProgress = {
  draft: Draft
  marks: readonly Mark[]
  startCode: string | null
  endCode: string | null
  connected: boolean
  revealed: boolean
}

export type ReplaySave = ReplayProgress & {
  id: string
  source: ReplayWindow['source']
  code: string
  date: string
  schemaVersion: 1
  version: number
  updatedAt: number
}

export class ReplayConflictError extends Error {
  constructor() {
    super('其他页面已修改本期回放')
    this.name = 'ReplayConflictError'
  }
}

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error('本机回放记录无效')
}

const progressFields = ['draft', 'marks', 'startCode', 'endCode', 'connected', 'revealed']
const saveFields = [...progressFields, 'id', 'source', 'code', 'date', 'schemaVersion', 'version', 'updatedAt']

// Only the visitor's picks and annotations can cross the storage boundary.
// A reveal flag never contains the answer, the next target or a draw snapshot.
function exact(value: object, fields: string[]) {
  check(value && typeof value === 'object' && Object.keys(value).length === fields.length &&
    fields.every(key => Object.hasOwn(value, key)))
}

function checkTarget({ source, target }: ReplayWindow) {
  check(source === 'snapshot' || (!live && source === 'sample'))
  check(typeof target.code === 'string' && /^\d+$/.test(target.code))
  check(typeof target.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(target.date) &&
    Number.isFinite(Date.parse(target.date)) && new Date(target.date).toISOString().slice(0, 10) === target.date)
}

function checkProgress({ history, target }: ReplayWindow, progress: ReplayProgress) {
  const { draft, marks, startCode, endCode, connected, revealed } = progress
  check(typeof connected === 'boolean' && typeof revealed === 'boolean')
  exact(draft, ['pick', 'locked', 'excluded', 'origin'])
  exact(draft.pick, ['reds', 'blue'])
  exact(draft.locked, ['reds', 'blue'])
  exact(draft.excluded, ['reds', 'blues'])
  check(validDraft(draft) && draft.origin !== 'ai')
  for (const array of [marks, draft.pick.reds, draft.locked.reds, draft.excluded.reds, draft.excluded.blues]) {
    check(Array.isArray(array) && Object.keys(array).length === array.length)
  }

  // The API validates archive order. A mark can be outside the selected view,
  // but both endpoints must exist in the same replay window or on its target.
  const codes = history.map(row => row.code)
  if (codes.length) {
    check(startCode !== null && endCode !== null)
    const start = codes.indexOf(startCode)
    check(start >= 0 && codes.indexOf(endCode) >= start)
  } else check(startCode === null && endCode === null)
  const allowed = new Set([...codes, target.code])
  const ids = new Set<string>()
  function endpoint(point: Point) {
    exact(point, ['code', 'color', 'n'])
    check(allowed.has(point.code))
  }
  for (const mark of marks) {
    check(isMark(mark) && mark.id.trim() && !ids.has(mark.id))
    ids.add(mark.id)
    exact(mark, mark.kind === 'line' ? ['id', 'kind', 'a', 'b'] : ['id', 'kind', 'a'])
    endpoint(mark.a)
    if (mark.kind === 'line') endpoint(mark.b)
  }
}

export function decodeReplay(data: ReplayWindow, row: ReplaySave | undefined): ReplaySave | null {
  if (row === undefined) return null
  exact(row, saveFields)
  check(row.source === data.source && row.code === data.target.code && row.date === data.target.date)
  check(row.schemaVersion === 1 && typeof row.id === 'string' && row.id.trim())
  check(Number.isSafeInteger(row.version) && row.version > 0 && Number.isSafeInteger(row.updatedAt) &&
    row.updatedAt >= 0 && Number.isFinite(new Date(row.updatedAt).getTime()))
  checkProgress(data, row)
  return row
}

function openReplays(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) throw new Error('当前浏览器不支持本机存储')
    const request = indexedDB.open(live ? 'shicai-personal-live-replays' : 'shicai-replays', 1)
    let blocked = false
    request.onblocked = () => {
      blocked = true
      reject(new Error('请先关闭其他回放页，再重试'))
    }
    request.onupgradeneeded = () => {
      if (blocked) return request.transaction!.abort()
      request.result.createObjectStore('replays', { keyPath: ['source', 'code'] })
    }
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      db.onversionchange = () => db.close()
      if (blocked) db.close()
      else resolve(db)
    }
  })
}

// Read and compare versions in the same transaction. A missing or corrupt row
// cannot be silently replaced by a stale tab's next autosave.
async function withReplay<T>(data: ReplayWindow, mode: IDBTransactionMode,
  apply: (current: ReplaySave | null, store: IDBObjectStore) => T): Promise<T> {
  checkTarget(data)
  const db = await openReplays()
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction('replays', mode)
      const store = tx.objectStore('replays')
      const read = store.get([data.source, data.target.code])
      let value: T
      let failure: unknown
      tx.oncomplete = () => resolve(value)
      tx.onabort = () => reject(failure ?? tx.error ?? new Error('本机回放操作中断'))
      read.onsuccess = () => {
        try {
          value = apply(decodeReplay(data, read.result), store)
        } catch (error) {
          failure = error
          tx.abort()
        }
      }
    })
  } finally {
    db.close()
  }
}

export function readReplay(data: ReplayWindow): Promise<ReplaySave | null> {
  return withReplay(data, 'readonly', current => current)
}

export async function writeReplay(data: ReplayWindow, progress: ReplayProgress, expectedVersion: number): Promise<number> {
  check(Number.isSafeInteger(expectedVersion) && expectedVersion >= 0 && expectedVersion < Number.MAX_SAFE_INTEGER)
  exact(progress, progressFields)
  checkProgress(data, progress)
  const snapshot = structuredClone(progress)
  return withReplay(data, 'readwrite', (current, store) => {
    if ((current?.version ?? 0) !== expectedVersion) throw new ReplayConflictError()
    const row: ReplaySave = {
      ...snapshot, id: current?.id ?? newId(), source: data.source, code: data.target.code,
      date: data.target.date, schemaVersion: 1, version: expectedVersion + 1, updatedAt: Date.now(),
    }
    store.put(row)
    return row.version
  })
}
