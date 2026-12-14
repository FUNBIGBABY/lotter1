import { newId } from '../domain/book'
import type { Draft } from '../domain/picker'
import { ticketKey, type Ticket } from '../domain/tickets'
import { AccountError, accountRequest } from './accountRequest'
import type { components } from './api.generated'
import type { GuestRecords } from './guestRecords'
import { copyIssue, type Change } from './syncApi'
import { slot } from './syncReplica'

type Api = components['schemas']
type Batch = Api['ImportInput']
export type Choices = {
  selection: boolean
  favorites: boolean
  analyses: boolean
  draft?: 'keep' | 'copy' | 'replace'
}

export function countRecords(records: GuestRecords | ReturnType<typeof chooseRecords>) {
  return records.picks.length + records.drafts.length + records.favorites.length + records.analyses.length
}

function sameDraft(a: Draft, b: Draft) {
  // Compare the rules too, including drafts made up solely of exclusions.
  return a.origin === b.origin && a.pick.blue === b.pick.blue && a.locked.blue === b.locked.blue &&
    a.pick.reds.join() === b.pick.reds.join() && a.locked.reds.join() === b.locked.reds.join() &&
    a.excluded.reds.join() === b.excluded.reds.join() && a.excluded.blues.join() === b.excluded.blues.join()
}

export function draftCopies(items: ReadonlyMap<string, Change>) {
  const copies = []
  for (const row of items.values()) {
    if (row.entity !== 'draft' || !row.value) continue
    const issue = copyIssue(row.key)
    if (issue) copies.push({ issue, id: row.key, value: row.value })
  }
  return copies.sort((a, b) => Number(b.issue) - Number(a.issue))
}

export function compareRecords(local: GuestRecords, account: ReadonlyMap<string, Change>,
  issue: string | undefined, confirmed: readonly Ticket[]) {
  const tickets = new Set(confirmed.map(ticketKey))
  const current = local.picks.filter(item => item.issue === issue)
  const picks = current.filter(item => !tickets.has(ticketKey(item)))
  const row = issue && account.get(slot('draft', issue))
  const primary = row && row.entity === 'draft' ? row.value : null
  const candidate = local.drafts.find(item => item.issue === issue)
  const identical = candidate && ((primary && sameDraft(primary, candidate.value)) ||
    draftCopies(account).some(copy => copy.issue === issue && sameDraft(copy.value, candidate.value)))
  const draft = identical ? undefined : candidate
  const conflict = draft && primary ? primary : null
  const closed = local.picks.length - current.length + local.drafts.length - Number(!!candidate)

  const names = new Set<string>()
  const favoriteKey = (item: Ticket & { name: string }) => ticketKey(item) + ':' + item.name
  for (const record of account.values()) {
    if (record.entity === 'favorite' && record.value) names.add(favoriteKey(record.value))
  }
  const favorites = local.favorites.filter(({ value }) => {
    const key = favoriteKey(value)
    if (names.has(key)) return false
    names.add(key)
    return true
  })
  const analyses = local.analyses.filter(item => !account.get(slot('analysis', item.issue))?.value)
  const markCount = analyses.reduce((sum, item) => sum + item.value.marks.length, 0)
  return { picks, draft, conflict, favorites, analyses, markCount, closed,
    repeated: current.length - picks.length + Number(!!identical) }
}

export type Comparison = ReturnType<typeof compareRecords>

export function chooseRecords(plan: Comparison, choices: Choices) {
  const { draft, conflict } = plan
  const mode = conflict ? choices.draft : 'primary'
  const drafts: Batch['drafts'] = []
  if (draft && choices.selection && mode && mode !== 'keep') drafts.push({ ...draft, mode })
  return {
    picks: choices.selection ? plan.picks : [],
    favorites: choices.favorites ? plan.favorites : [],
    analyses: choices.analyses ? plan.analyses : [],
    drafts,
  }
}

const messages = {
  SESSION_CHANGED: '登录已变化，请重新核实账号。',
  VERSION_CONFLICT: '其他设备已更新账号记录，请重新预览后选择。',
  ISSUE_CLOSED: '原期已截止，未写入账号。请重新核实期次。',
  SCHEDULE_UNKNOWN: '期次安排待核实，请稍后重新预览。',
  IMPORT_CONFLICT: '本机记录在上次导入后有修改，本次未写入。请保留原件，或单独导入其他类别。',
  INVALID_QUERY: '导入内容无效，请检查本机记录。',
  INVALID_SYNC: '请检查本机选号规则与标记，或单独导入其他类别。',
  UNKNOWN: '暂时无法确认导入结果。本机原件仍在，请联网后刷新账号并重新预览。',
}
function failure(code?: string) {
  if (code === 'SESSION_CHANGED') window.dispatchEvent(new Event('shicai-session-stale'))
  return new AccountError(code && Object.hasOwn(messages, code) ? messages[code as keyof typeof messages] : messages.UNKNOWN)
}

export async function importRecords(csrf: string, source: string, cursor: number,
  records: ReturnType<typeof chooseRecords>, signal: AbortSignal) {
  const input: Batch = { request_id: newId(), source_id: source, base_version: cursor, ...records }
  const result = await accountRequest<Api['ImportResult']>('me/imports', 'POST', csrf, input, signal, failure)
  const { revision, imported, skipped } = result
  if (![revision, imported, skipped].every(n => Number.isSafeInteger(n) && n >= 0) ||
      imported + skipped !== countRecords(records) || revision < cursor || (imported && revision === cursor)) {
    throw failure()
  }
  return { imported, skipped }
}
