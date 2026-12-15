import { personal, profileLabel } from '../trialModes'
import { emptyBook, newId, saveCandidate, validateBook, type Book, type Entry } from '../domain/book'
import { validDate } from '../domain/exportSheet'
import type { Draft } from '../domain/picker'
import type { components } from './api.generated'
import { AccountError, accountRequest } from './accountRequest'

type Api = components['schemas']
export type AccountSheet = Omit<Api['AccountSheet'], 'picks'> & { picks: Entry[] }
export type HistoryDeletion = Api['HistoryDeleteInput']
export type SheetChange = { request_id: string; base_version: number } & (
  | { action: 'add'; entry: Entry; draft_version?: number }
  | { action: 'edit'; entry: Entry }
  | { action: 'remove'; id: string }
)

// Supplying draft_version would consume the synced main row in this transaction.
export function candidateChange(book: Book, candidate: Draft): SheetChange | string {
  const next = saveCandidate(book, candidate)
  if (typeof next === 'string') return next
  return { action: 'add', request_id: newId(), base_version: book.version, entry: next.picks.at(-1)! }
}

const errors = {
  SESSION_CHANGED: personal ? '本机会话已变化，请重新连接。' : '登录已变化，请重新核实账号。',
  VERSION_CONFLICT: '其他设备已更新号码单。本次修改未保存，请先载入最新号码单再操作。',
  DRAFT_CONFLICT: '其他设备已更新草稿。请核实最新号码后重新确认。',
  REQUEST_REUSED: '这次操作与之前的请求不一致，请重新载入号码单。',
  ISSUE_CLOSED: '本期已截止，不能再修改。请到' + profileLabel + '历史查看。',
  ISSUE_OPEN: '本期尚未截止，无法删除历史记录。',
  HISTORY_NOT_FOUND: '该期已经没有' + profileLabel + '选注了。',
  INVALID_HISTORY: '请重新核对需要删除的期次和记录版本。',
  SCHEDULE_UNKNOWN: '本期安排尚未核实，请稍后重试。',
  DUPLICATE_PICK: '这组号码已在' + profileLabel + '号码单中。',
  PICK_NOT_FOUND: '这注号码已移除，请重新载入号码单。',
  INVALID_PICK: '请核对所选号码。',
  SHEET_UNAVAILABLE: '暂时无法核实' + profileLabel + '号码单，请稍后重试。',
}
export class SheetFailure extends AccountError {
  constructor(readonly code: keyof typeof errors) { super(errors[code]) }
}
function failure(code?: string) {
  if (code === 'SESSION_CHANGED') window.dispatchEvent(new Event('shicai-session-stale'))
  if (code === 'INVALID_QUERY') return new SheetFailure('INVALID_PICK')
  return new SheetFailure(code && Object.hasOwn(errors, code) ? code as keyof typeof errors : 'SHEET_UNAVAILABLE')
}

function sheetOf(data: Api['AccountSheet'], expected: string): AccountSheet {
  if (data.code !== expected || !validDate(data.draw_date) || typeof data.closed !== 'boolean') throw failure()
  const { code, draw_date, version, closed, picks } = data
  try { validateBook({ ...emptyBook(code), version, picks }) } catch { throw failure() }
  if (picks.some(pick => !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(pick.id))) throw failure()
  return { code, draw_date, version, closed, picks }
}
function path(code: string) {
  if (!/^\d+$/.test(code)) throw failure()
  return 'me/issues/' + code
}

export async function getSheet(code: string, csrf: string, signal?: AbortSignal) {
  const data = await accountRequest<Api['SheetResponse']>(path(code), 'GET', csrf, undefined, signal, failure)
  return sheetOf(data, code)
}

export async function getHistory(csrf: string, before?: string, signal?: AbortSignal) {
  const url = 'me/history' + (before ? '?before=' + encodeURIComponent(before) : '')
  const { items, next_before } = await accountRequest<Api['SheetHistory']>(url, 'GET', csrf, undefined, signal, failure)
  if (!Array.isArray(items) || items.some(item => typeof item.code !== 'string' || !/^\d+$/.test(item.code) ||
    !validDate(item.draw_date) || item.code === before
    || !Number.isSafeInteger(item.count) || item.count < 1) ||
    new Set(items.map(item => item.code)).size !== items.length ||
    (next_before !== null && (typeof next_before !== 'string' || next_before !== items.at(-1)?.code))) throw failure()
  return { items, next_before }
}

export async function deleteHistory(code: string, csrf: string, deletion: HistoryDeletion, signal: AbortSignal) {
  if (!/^\d+$/.test(code)) throw failure('INVALID_HISTORY')
  const { request_id, base_version, analysis_version, delete_analysis } = deletion
  const result = await accountRequest<Api['HistoryDeleteResult']>('me/history/' + code, 'DELETE', csrf,
    { request_id, base_version, analysis_version, delete_analysis }, signal,
    code => failure(code === 'INVALID_QUERY' ? 'INVALID_HISTORY' : code))
  if (result.operation_id !== request_id || result.code !== code || result.delete_analysis !== delete_analysis ||
      !Number.isSafeInteger(result.revision) || result.revision < 1 ||
      (delete_analysis && result.revision <= analysis_version) || typeof result.replayed !== 'boolean') throw failure()
  return result
}

export async function writeSheet(code: string, csrf: string, change: SheetChange, signal?: AbortSignal) {
  const { action, request_id, base_version } = change
  const base: Api['SheetMutation'] = { request_id, base_version }
  const input: Api['SheetMutation'] | Api['AddPickInput'] = action === 'remove' ? base : {
    ...base, reds: [...change.entry.reds], blue: change.entry.blue, origin: change.entry.origin,
    ...(action === 'add' && change.draft_version ? { draft_version: change.draft_version } : {}),
  }
  const id = action === 'remove' ? change.id : action === 'edit' ? change.entry.id : null
  const url = path(code) + '/picks' + (id ? '/' + encodeURIComponent(id) : '')
  const method = action === 'remove' ? 'DELETE' : action === 'edit' ? 'PUT' : 'POST'
  const result = await accountRequest<Api['SheetReceipt']>(url, method, csrf, input, signal, failure)
  const sheet = sheetOf(result.sheet, code)
  if (sheet.version <= base_version || !Number.isSafeInteger(result.revision) || result.revision < 1 ||
    typeof result.replayed !== 'boolean' || !Number.isFinite(Date.parse(result.accepted_at))) throw failure()
  return { sheet, replayed: result.replayed, revision: result.revision }
}
