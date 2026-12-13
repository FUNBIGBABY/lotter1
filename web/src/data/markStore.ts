import { isMark, type Mark } from '../domain/marks'

export type Analysis = {
  target: string
  version: number
  startCode: string
  endCode: string
  connected: boolean
  marks: readonly Mark[]
}

export class AnalysisConflictError extends Error {
  constructor() {
    super('其他页面已更新本期标记')
    this.name = 'AnalysisConflictError'
  }
}

type Stamp = { schemaVersion: number; version: number; updatedAt: number; target: string }
type Header = Stamp & Omit<Analysis, 'marks'> & { count: number }
type StoredMark = Stamp & { position: number; mark: Mark }
const schemaVersion = 1

function issue(value: unknown): value is string {
  return typeof value === 'string' && /^\d+$/.test(value)
}

function validate(data: Analysis) {
  if (!issue(data.target) || !issue(data.startCode) || !issue(data.endCode)
    || typeof data.connected !== 'boolean' || !Array.isArray(data.marks)
    || !data.marks.every(isMark) || new Set(data.marks.map(m => m.id)).size !== data.marks.length) {
    throw new Error('本期分析数据无效')
  }
}

// The target index returns marks in key order. Restore the original layering for erasing.
export function decodeAnalysis(target: string, header: Header | undefined, rows: StoredMark[]): Analysis | null {
  if (!header && !rows.length) return null
  if (!header || header.target !== target || header.schemaVersion !== schemaVersion
    || !Number.isSafeInteger(header.version) || header.version < 1 || rows.length !== header.count) {
    throw new Error('本期分析记录不完整')
  }
  const { version, startCode, endCode, connected } = header
  const marks = rows.sort((a, b) => a.position - b.position).map((row, index) => {
    if (row.position !== index || row.target !== target || row.version !== version
      || row.schemaVersion !== schemaVersion) throw new Error('本期标记与分析记录不匹配')
    return row.mark
  })
  const data = { target, version, startCode, endCode, connected, marks }
  validate(data)
  return data
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) throw new Error('当前浏览器不支持本机存储')
    const request = indexedDB.open('shicai-demo', schemaVersion)
    let blocked = false
    request.onblocked = () => {
      blocked = true
      reject(new Error('请先关闭其他预览页，再重试'))
    }
    request.onupgradeneeded = () => {
      if (blocked) return request.transaction!.abort()
      request.result.createObjectStore('analyses', { keyPath: 'target' })
      const marks = request.result.createObjectStore('marks', { keyPath: ['target', 'mark.id'] })
      marks.createIndex('target', 'target')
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

// Read, check the previous version and replace only this target in one transaction.
// Queue writes inside the request callback so the transaction cannot auto-commit early.
async function transact<T>(target: string, mode: IDBTransactionMode,
  run: (current: Analysis | null, analyses: IDBObjectStore, marks: IDBObjectStore) => T): Promise<T> {
  if (!issue(target)) throw new Error('分析期号无效')
  const db = await openDatabase()
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(['analyses', 'marks'], mode)
      let result: T
      tx.oncomplete = () => resolve(result)
      tx.onabort = () => reject(tx.error ?? new Error('本机存储操作中断'))
      const analyses = tx.objectStore('analyses')
      const marks = tx.objectStore('marks')
      const header = analyses.get(target)
      const rows = marks.index('target').getAll(target)
      rows.onsuccess = () => {
        try {
          result = run(decodeAnalysis(target, header.result, rows.result), analyses, marks)
        } catch (error) {
          tx.abort()
          reject(error)
        }
      }
    })
  } finally {
    db.close()
  }
}

export function readAnalysis(target: string): Promise<Analysis | null> {
  return transact(target, 'readonly', current => current)
}

export async function writeAnalysis(data: Analysis, expectedVersion: number): Promise<number> {
  validate(data)
  const { target, startCode, endCode, connected, marks } = data
  return transact(target, 'readwrite', (current, analyses, store) => {
    if ((current?.version ?? 0) !== expectedVersion) throw new AnalysisConflictError()
    const version = expectedVersion + 1
    const stamp = { schemaVersion, version, target, updatedAt: Date.now() }
    analyses.put({ ...stamp, startCode, endCode, connected, count: marks.length })
    const retained = new Set(marks.map(mark => mark.id))
    for (const old of current?.marks ?? []) {
      if (!retained.has(old.id)) store.delete([target, old.id])
    }
    marks.forEach((mark, position) => store.put({ ...stamp, position, mark }))
    return version
  })
}
