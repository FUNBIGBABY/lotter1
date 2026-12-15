import { emptyBook, hasDraft, validDraft, validateBook, validateLibrary, type Entry } from '../domain/book'
import { isMark, type Point } from '../domain/marks'
import type { GuestRecords } from './guestRecords'

export const MAX_MIGRATION_BYTES = 4 * 1024 * 1024
const format = 'shicai-records'
const version = 1
const invalid = '迁移文件无效或版本不支持，请从旧版重新导出。'
const tooLarge = '迁移文件超过 4 MB，无法导入。'

function check(value: unknown) {
  if (!value) throw new Error(invalid)
}

// Reject unknown fields at every level, including fields which might otherwise
// be copied into the request by a spread (mode, operation ID, private data).
function fields(value: object, ...names: string[]) {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every(key => Object.hasOwn(value, key)))
}

function unique(values: Set<string>, value: string) {
  check(!values.has(value))
  values.add(value)
}

function uuid(id: string, ids?: Set<string>) {
  check(typeof id === 'string' && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))
  if (ids) unique(ids, id)
}

function issue(code: string) {
  check(typeof code === 'string' && /^\d+$/.test(code))
}

function endpoint(point: Point) {
  fields(point, 'code', 'color', 'n')
  return [point.code, point.color, point.n].join(':')
}

function validate(records: GuestRecords) {
  fields(records, 'sourceId', 'picks', 'drafts', 'favorites', 'analyses')
  check([records.picks, records.drafts, records.favorites, records.analyses].every(Array.isArray))
  if (!records.sourceId) throw new Error(invalid)
  uuid(records.sourceId)

  const sheets = new Map<string, Entry[]>()
  const picks = new Set<string>()
  for (const item of records.picks) {
    fields(item, 'id', 'issue', 'reds', 'blue', 'origin')
    uuid(item.id, picks)
    issue(item.issue)
    if (!sheets.has(item.issue)) sheets.set(item.issue, [])
    sheets.get(item.issue)!.push(item)
  }
  for (const [code, entries] of sheets) validateBook({ ...emptyBook(code), picks: entries })

  const drafts = new Set<string>()
  const draftIssues = new Set<string>()
  for (const item of records.drafts) {
    fields(item, 'id', 'issue', 'value')
    uuid(item.id, drafts)
    issue(item.issue)
    unique(draftIssues, item.issue)
    const draft = item.value
    fields(draft, 'origin', 'pick', 'locked', 'excluded')
    fields(draft.pick, 'reds', 'blue')
    fields(draft.locked, 'reds', 'blue')
    fields(draft.excluded, 'reds', 'blues')
    check(validDraft(draft) && hasDraft(draft))
  }

  const favorites = records.favorites.map(item => {
    fields(item, 'id', 'value')
    uuid(item.id)
    fields(item.value, 'name', 'reds', 'blue')
    check(typeof item.value.name === 'string' && !item.value.name.includes('\0') &&
      item.value.name.trim() === item.value.name)
    return { ...item.value, id: item.id }
  })
  validateLibrary({ sourceId: records.sourceId, favoritesVersion: 0, favorites })

  const marks = new Set<string>()
  const targets = new Set<string>()
  for (const item of records.analyses) {
    fields(item, 'issue', 'value')
    issue(item.issue)
    unique(targets, item.issue)
    const analysis = item.value
    fields(analysis, 'startCode', 'endCode', 'connected', 'marks')
    issue(analysis.startCode)
    issue(analysis.endCode)
    check(typeof analysis.connected === 'boolean' && Array.isArray(analysis.marks) && analysis.marks.length)
    const shapes = new Set<string>()
    for (const mark of analysis.marks) {
      check(isMark(mark))
      uuid(mark.id, marks)
      if (mark.kind === 'line') {
        fields(mark, 'id', 'kind', 'a', 'b')
        unique(shapes, [endpoint(mark.a), endpoint(mark.b)].sort().join('/'))
      } else {
        fields(mark, 'id', 'kind', 'a')
        unique(shapes, endpoint(mark.a))
      }
    }
  }
}

export function decodeMigrationFile(text: string): GuestRecords {
  if (new TextEncoder().encode(text).length > MAX_MIGRATION_BYTES) throw new Error(tooLarge)
  try {
    const file = JSON.parse(text)
    fields(file, 'format', 'version', 'records')
    check(file.format === format && file.version === version)
    validate(file.records)
    return file.records
  } catch {
    throw new Error(invalid)
  }
}

export function encodeMigrationFile(records: GuestRecords): string {
  const text = JSON.stringify({ format, version, records })
  decodeMigrationFile(text)
  return text
}

export async function readMigrationFile(file: File): Promise<GuestRecords> {
  if (file.size > MAX_MIGRATION_BYTES) throw new Error(tooLarge)
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
  } catch {
    throw new Error('无法读取文件，请重新选择旧版导出的 JSON 文件。')
  }
  return decodeMigrationFile(text)
}
