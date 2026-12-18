import type { components } from '../data/api.generated'
import type { Draw } from './draw'
import { checkHistoryResult } from './historyCheck'
import type { HistoryRequest } from './historyQuery'
import { boundedRows } from './liveAnalysis'

type Snapshot = { issue: string; generation: number }
type HistoryTurn = {
  historyResult?: components['schemas']['HistoryResult']
  historySnapshot?: Snapshot
  archived?: Snapshot
}

// Reconstruct only the verified ranges. No previous question, provider
// answer, draft or signed ticket is inherited by a history follow-up.
export function historyContext(turn: HistoryTurn, current: Snapshot, all: readonly Draw[]): HistoryRequest | undefined {
  const result = turn.historyResult
  const snapshot = turn.archived ?? turn.historySnapshot
  if (!result || snapshot?.issue !== current.issue || snapshot.generation !== current.generation) return
  const { query, recent, baseline } = result
  const select = (range: typeof recent) => boundedRows(all, { from: range.from_issue, to: range.to_issue })
  const rows = select(recent)
  if (!rows) return
  const request = { query, rows, baseline: baseline ? select(baseline) : undefined }
  if (checkHistoryResult(result, request)) return request
}
