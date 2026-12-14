import { hasResult, type Draw } from '../domain/draw'
import { isMark, type Mark } from '../domain/marks'
import { transact } from './database'

export type Analysis = {
  target: string
  version: number
  startCode: string
  endCode: string
  connected: boolean
  marks: readonly Mark[]
  // Legacy analyses stored only the range. New ones can outlive the API's rolling window.
  snapshot?: readonly Draw[]
}

export type AnalysisSummary = Omit<Analysis, 'marks' | 'snapshot'> & { count: number; updatedAt: number }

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
  return typeof value === 'string' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value))
}

function validDate(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(value)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}

function validDraw(draw: Draw) {
  if (!draw || !issue(draw.code) || !validDate(draw.date) || !Array.isArray(draw.reds)) return false
  if (draw.gapBefore !== undefined && typeof draw.gapBefore !== 'boolean') return false
  if (draw.previousCode !== null && (draw.gapBefore || !issue(draw.previousCode)
    || Number(draw.previousCode) >= Number(draw.code))) return false
  if (draw.resultState === 'pending' || draw.resultState === 'review') {
    return draw.reds.length === 0 && draw.blue === null
  }
  return (draw.resultState === undefined || draw.resultState === 'verified') && hasResult(draw)
}

function validView({ target, startCode, endCode, connected, snapshot }: Omit<Analysis, 'marks' | 'version'>) {
  if (!issue(target) || !issue(startCode) || !issue(endCode) || typeof connected !== 'boolean'
    || Number(startCode) > Number(endCode) || Number(endCode) >= Number(target)) return false
  if (snapshot === undefined) return true
  if (!Array.isArray(snapshot) || !snapshot.length || snapshot.length > 100) return false
  let previous: Draw | undefined
  for (const draw of snapshot) {
    if (!validDraw(draw) || Number(draw.code) >= Number(target)) return false
    if (previous && (Number(previous.code) >= Number(draw.code) || previous.date >= draw.date
      || (!draw.gapBefore && draw.previousCode !== previous.code))) return false
    previous = draw
  }
  return snapshot.some(d => d.code === startCode) && snapshot.some(d => d.code === endCode)
}

function validHeader(header: Header) {
  return !!header && header.schemaVersion === schemaVersion
    && Number.isSafeInteger(header.version) && header.version > 0
    && Number.isSafeInteger(header.updatedAt) && header.updatedAt >= 0 && Number.isFinite(new Date(header.updatedAt).getTime())
    && Number.isSafeInteger(header.count) && header.count >= 0 && validView(header)
}

function validateMarks({ marks, target }: Analysis) {
  const validCode = (code: string) => code === target || (issue(code) && Number(code) < Number(target))
  if (!Array.isArray(marks) || !marks.every(m => isMark(m) && validCode(m.a.code)
    && (m.kind === 'circle' || validCode(m.b.code))) || new Set(marks.map(m => m.id)).size !== marks.length) {
    throw new Error('本期分析数据无效')
  }
}

// Only open the mark rows for the selected issue. One broken header cannot hide other issues.
export function decodeSummaries(headers: readonly Header[]): AnalysisSummary[] {
  return headers.filter(h => validHeader(h) && h.count > 0)
    .map(({ target, version, updatedAt, count, startCode, endCode, connected }) =>
      ({ target, version, updatedAt, count, startCode, endCode, connected }))
    .sort((a, b) => Number(b.target) - Number(a.target))
}

export function listAnalyses(): Promise<AnalysisSummary[]> {
  return transact(['analyses'], 'readonly', tx => {
    const headers = tx.objectStore('analyses').getAll()
    return { last: headers, apply: () => decodeSummaries(headers.result) }
  })
}

// The target index returns marks in key order. Restore the original layering for erasing.
export function decodeAnalysis(target: string, header: Header | undefined, rows: StoredMark[]): Analysis | null {
  if (!header && !rows.length) return null
  if (!header || header.target !== target || !validHeader(header) || rows.length !== header.count) {
    throw new Error('本期分析记录不完整')
  }
  const { version, startCode, endCode, connected, snapshot } = header
  const marks = rows.sort((a, b) => a.position - b.position).map((row, index) => {
    if (row.position !== index || row.target !== target || row.version !== version
      || row.schemaVersion !== schemaVersion) throw new Error('本期标记与分析记录不匹配')
    return row.mark
  })
  const data: Analysis = { target, version, startCode, endCode, connected, marks }
  if (marks.length && snapshot) data.snapshot = snapshot
  validateMarks(data)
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
  if (!validView(data)) throw new Error('本期分析视图无效')
  validateMarks(data)
  const { target, startCode, endCode, connected, marks, snapshot } = data
  return withAnalysis(target, 'readwrite', (current, analyses, store) => {
    if ((current?.version ?? 0) !== expectedVersion) throw new AnalysisConflictError()
    const version = expectedVersion + 1
    const stamp = { schemaVersion, version, target, updatedAt: Date.now() }
    const header: Header = { ...stamp, startCode, endCode, connected, count: marks.length }
    if (marks.length && snapshot) header.snapshot = snapshot
    analyses.put(header)
    const retained = new Set(marks.map(mark => mark.id))
    for (const old of current?.marks ?? []) {
      if (!retained.has(old.id)) store.delete([target, old.id])
    }
    marks.forEach((mark, position) => store.put({ ...stamp, position, mark }))
    return version
  })
}
