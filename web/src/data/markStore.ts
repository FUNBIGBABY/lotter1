import { isMark, type Mark } from '../domain/marks'
import { transact } from './database'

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

async function withAnalysis<T>(target: string, mode: IDBTransactionMode,
  run: (current: Analysis | null, analyses: IDBObjectStore, marks: IDBObjectStore) => T): Promise<T> {
  if (!issue(target)) throw new Error('分析期号无效')
  return transact(['analyses', 'marks'], mode, tx => {
    const analyses = tx.objectStore('analyses')
    const marks = tx.objectStore('marks')
    const header = analyses.get(target)
    const rows = marks.index('target').getAll(target)
    return { last: rows, apply: () => run(decodeAnalysis(target, header.result, rows.result), analyses, marks) }
  })
}

export function readAnalysis(target: string): Promise<Analysis | null> {
  return withAnalysis(target, 'readonly', current => current)
}

export async function writeAnalysis(data: Analysis, expectedVersion: number): Promise<number> {
  validate(data)
  const { target, startCode, endCode, connected, marks } = data
  return withAnalysis(target, 'readwrite', (current, analyses, store) => {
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
