import type { components } from './api.generated'
import { AccountError, accountRequest } from './accountRequest'
import { hasDraft, validDraft, validateLibrary, type Favorite } from '../domain/book'
import { isMark } from '../domain/marks'
import type { Draft } from '../domain/picker'
import type { Analysis } from './markStore'

type Api = components['schemas']
export type SyncedAnalysis = Omit<Analysis, 'version' | 'target' | 'snapshot'> & { updatedAt: number }
export type Values = { draft: Draft; favorite: Omit<Favorite, 'id'>; analysis: SyncedAnalysis; sheet: never }
export type Entity = Exclude<keyof Values, 'sheet'>
export type Change = { [K in keyof Values]: {
  entity: K; key: string; version: number; value: Values[K] | null
} & (K extends 'sheet' ? { removed: boolean } : K extends 'analysis' ? { historyDeleted?: boolean } : unknown) }[keyof Values]
export type Edit = { entity: Entity; key: string; request_id: string; base_version: number; value: Change['value'] }
const paths = { draft: 'drafts', favorite: 'favorites', analysis: 'analyses' }
export class SyncError extends AccountError {
  constructor(readonly code: string) { super(code) }
}
function failure(code?: string) {
  if (code === 'SESSION_CHANGED') window.dispatchEvent(new Event('shicai-session-stale'))
  return new SyncError(code ?? 'UNAVAILABLE')
}

const issue = (code: string) => typeof code === 'string' && /^\d+$/.test(code)
const uuid = (id: string) => typeof id === 'string' && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)
// Only imported draft copies have a compound key. Writes still address the
// primary draft by issue, so a copy can never replace it during a pull.
export function copyIssue(key: string) {
  if (typeof key !== 'string') return
  const parts = key.split(':')
  if (parts.length === 2 && issue(parts[0]) && uuid(parts[1])) return parts[0]
}
function changeOf(change: Api['SyncChange']): Change {
  const { entity, key, version, removed, value, history_deleted } = change
  if (!Number.isSafeInteger(version) || version < 0 || typeof removed !== 'boolean' ||
    (history_deleted != null && (typeof history_deleted !== 'boolean' || (history_deleted && (entity !== 'analysis' || !removed)))) ||
    (entity === 'favorite' ? !uuid(key) : !issue(key) && !(entity === 'draft' && copyIssue(key))) ||
    (entity !== 'sheet' && removed !== (value === null))) throw failure()
  // Both live and deleted sheets have null content on the changes feed.
  const record = { entity, key, version, value, ...(entity === 'sheet' && { removed }),
    ...(history_deleted && { historyDeleted: true }) } as Change
  switch (record.entity) {
    case 'draft':
      if (record.value && (!validDraft(record.value) || !hasDraft(record.value))) throw failure()
      break
    case 'favorite':
      if (record.value) validateLibrary({ favorites: [{ ...record.value, id: key }], favoritesVersion: version, sourceId: null })
      break
    case 'analysis':
      if (record.value) {
        const a = record.value
        if (!issue(a.startCode) || !issue(a.endCode) || typeof a.connected !== 'boolean'
          || !Number.isSafeInteger(a.updatedAt) || !Array.isArray(a.marks) ||
          !a.marks.every(m => isMark(m) && uuid(m.id))) throw failure()
      }
      break
    case 'sheet':
      if (value !== null) throw failure()
      break
    default: throw failure()
  }
  return record
}

export async function getChanges(csrf: string, after: number | undefined, signal: AbortSignal) {
  const url = 'me/changes' + (after === undefined ? '' : '?after=' + after)
  const page = await accountRequest<Api['SyncPage']>(url, 'GET', csrf, undefined, signal, failure)
  const { reset, cursor, more } = page
  if (typeof reset !== 'boolean' || typeof more !== 'boolean' || !Number.isSafeInteger(cursor) || cursor < 0 ||
      (!reset && (after === undefined || cursor < after)) || (more && cursor === after)) throw failure()
  return { reset, cursor, more, changes: page.changes.map(changeOf) }
}

export async function writeChange(csrf: string, edit: Edit, signal: AbortSignal) {
  const { entity, key, value, request_id, base_version } = edit
  let input: object | null = value
  if (entity === 'analysis' && value) {
    const { marks, connected, startCode, endCode } = value as SyncedAnalysis
    input = { marks, connected, startCode, endCode }
  }
  const result = await accountRequest<Api['SyncReceipt']>('me/' + paths[entity] + '/' + encodeURIComponent(key),
    'PUT', csrf, { request_id, base_version, value: input }, signal, failure)
  const change = changeOf(result.change)
  if (change.key !== key || change.entity !== entity || !Number.isSafeInteger(result.revision)
    || result.revision <= base_version || change.version < result.revision) throw failure()
  return { change, revision: result.revision }
}
