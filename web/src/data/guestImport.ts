import type { Draft } from '../domain/picker'
import { ticketKey, type Ticket } from '../domain/tickets'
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
  return records.picks.length + records.drafts.length + records.favorites.length +
    records.analyses.reduce((sum, item) => sum + item.value.marks.length, 0)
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
  let deletedAnalyses = 0
  const analyses = local.analyses.filter(item => {
    const row = account.get(slot('analysis', item.issue))
    if (row?.entity === 'analysis' && row.historyDeleted) {
      deletedAnalyses++
      return false
    }
    return !row?.value
  })
  const markCount = analyses.reduce((sum, item) => sum + item.value.marks.length, 0)
  return { picks, draft, conflict, favorites, analyses, deletedAnalyses, markCount, closed,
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
