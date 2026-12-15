import { newId } from '../domain/book'
import { AccountError, accountRequest } from './accountRequest'
import type { components } from './api.generated'
import { PendingSync } from './pendingSync'
import { personal, profileLabel } from '../trialModes'

type Api = components['schemas']
export type Batch = Api['ImportInput']
export type Receipt = Api['ImportResult']
export type ConfirmedImport = { input: Batch; result: Receipt }
export type ImportStatus = Api['ImportItemResult']['status']
export type Approved = Pick<Batch, 'picks' | 'drafts' | 'favorites' | 'analyses'>

export function importRows(input: Approved) {
  return [
    ...input.picks.map(item => ({ kind: 'pick' as const, item })),
    ...input.drafts.map(item => ({ kind: 'draft' as const, item })),
    ...input.favorites.map(item => ({ kind: 'favorite' as const, item })),
    ...input.analyses.flatMap(({ issue, value }) =>
      value.marks.map(item => ({ kind: 'mark' as const, item, issue }))),
  ]
}

const messages = {
  SESSION_CHANGED: personal ? '本机会话已变化，请重新连接。' : '登录已变化，请重新核实账号。',
  VERSION_CONFLICT: profileLabel + '记录已更新，请重新预览后选择。',
  REQUEST_REUSED: '该导入编号已用于其他内容，请重新预览。',
  IMPORT_RECEIPT_UNAVAILABLE: '旧版导入没有逐项回执，请核对' + profileLabel + '记录后重新预览。',
  INVALID_QUERY: '导入内容无效，请检查本机记录。',
  INVALID_SYNC: '请检查本机选号规则与标记，或单独导入其他类别。',
}
class Rejected extends AccountError {}
function failure(code?: string) {
  if (code === 'SESSION_CHANGED') window.dispatchEvent(new Event('shicai-session-stale'))
  if (code && Object.hasOwn(messages, code)) return new Rejected(messages[code as keyof typeof messages])
  return new AccountError(personal ? '暂时无法确认导入结果，请核实本机服务后重试。' : '暂时无法确认导入结果，请联网后重试。')
}

const statuses: ImportStatus[] = ['imported', 'duplicate', 'conflict', 'closed', 'unknown_issue', 'invalid']

function validate(input: Batch, result: Receipt) {
  const rows = importRows(input)
  const { revision, imported, skipped, items } = result
  if (input.request_id !== result.operation_id || typeof result.replayed !== 'boolean' ||
      !Array.isArray(items) || items.length !== rows.length || !items.length ||
      items.some((item, i) => item?.kind !== rows[i].kind || item.local_id !== rows[i].item.id ||
        !statuses.includes(item.status)) ||
      imported !== items.filter(item => item.status === 'imported').length || skipped !== items.length - imported ||
      !Number.isSafeInteger(revision) || revision !== input.base_version + Number(imported > 0)) throw failure()
}

// Only an explicit confirmation or retry can send a batch. A refresh can
// recover it in this tab, but must never put it in the automatic sync queue.
export class ImportSession {
  private journal: PendingSync
  private restoring?: Promise<void>
  private batch?: Batch
  private completed?: ConfirmedImport
  volatile = false
  constructor(private readonly csrf: string) {
    this.journal = new PendingSync(csrf, 'import')
  }
  get pending() { return this.batch }
  get last() { return this.completed }
  async restore() {
    if (!this.restoring) {
      const read = this.journal.read().then(([batch]) => {
        if (this.restoring === read) this.batch = batch
      }).catch(() => {
        // A different session cannot use an earlier session's consent.
        if (this.restoring === read) this.journal.clear()
      })
      this.restoring = read
    }
    await this.restoring
    return this.batch
  }
  clear() {
    this.restoring = Promise.resolve()
    this.batch = undefined
    this.completed = undefined
    this.volatile = false
    this.journal.clear()
  }
  async confirm(source: string, cursor: number, records: Approved, signal: AbortSignal) {
    await this.restore()
    signal.throwIfAborted()
    if (this.batch) throw failure()
    this.completed = undefined
    this.batch = structuredClone({ request_id: newId(), source_id: source, base_version: cursor, ...records })
    try { await this.journal.save([this.batch]) } catch { this.volatile = true }
    return this.retry(signal)
  }
  async retry(signal: AbortSignal) {
    signal.throwIfAborted()
    const input = this.batch
    if (!input) throw failure()
    try {
      const result = await accountRequest<Receipt>('me/imports', 'POST', this.csrf, input, signal, failure)
      signal.throwIfAborted()
      validate(input, result)
      this.clear()
      this.completed = { input, result }
      return this.completed
    } catch (error) {
      if (error instanceof Rejected) this.clear()
      throw error
    }
  }
}
