import { newId } from '../domain/book'
import { PendingSync } from './pendingSync'
import { ImportSession } from './importSession'
import { getChanges, SyncError, writeChange, type Change, type Edit, type Entity, type Values } from './syncApi'

export type Pending = Omit<Edit, 'request_id'> & {
  flight?: Edit
  changed?: boolean
  conflict?: string
}
export const slot = (entity: keyof Values, key: string) => entity + ':' + key
const idOf = ({ entity, key }: Change | Pending) => slot(entity, key)
const permanent = ['VERSION_CONFLICT', 'INVALID_SYNC', 'INVALID_QUERY', 'REQUEST_REUSED', 'ISSUE_CLOSED', 'SCHEDULE_UNKNOWN']

// All reads and writes for a tab share one queue. A receipt acknowledges a
// single entity, never the cursor: other devices may have written in between.
export class SyncReplica {
  private rows = new Map<string, Change>()
  private queue = new Map<string, Pending>()
  private journal: PendingSync
  readonly imports: ImportSession
  private cursor?: number
  private offline = false
  private volatile = false
  private listeners = new Set<() => void>()
  private active?: Promise<void>
  private controller?: AbortController
  private pull = false
  private restored = false
  private snapshot = this.build()
  constructor(private readonly csrf: string) {
    this.journal = new PendingSync(csrf)
    this.imports = new ImportSession(csrf)
  }
  private build() {
    const items = new Map(this.rows)
    const conflicts = []
    for (const [id, change] of this.queue) {
      items.set(id, { ...change, version: change.base_version } as Change)
      if (change.conflict) conflicts.push({ local: change, remote: this.rows.get(id) })
    }
    const status = this.offline ? 'offline' : conflicts.length ? 'conflict' : this.queue.size ? 'saving' : 'ready'
    return { items, conflicts, status, loading: this.cursor === undefined, volatile: this.volatile,
      pending: this.queue.size, pendingKeys: new Set(this.queue.keys()), cursor: this.cursor } as const
  }
  getSnapshot = () => this.snapshot
  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }
  private publish(save = false) {
    if (save) void this.journal.save([...this.queue.values()]).catch(() => {
      if (!this.volatile) { this.volatile = true; this.publish() }
    })
    this.snapshot = this.build()
    for (const fn of this.listeners) fn()
  }
  start() {
    const controller = new AbortController()
    this.controller = controller
    const visible = () => { if (!document.hidden) void this.refresh() }
    const offline = () => { this.offline = true; this.publish() }
    const leave = (event: BeforeUnloadEvent) => {
      if (!this.queue.size) return
      event.preventDefault()
      event.returnValue = true
    }
    const timer = window.setInterval(visible, 30000)
    window.addEventListener('online', this.refresh)
    window.addEventListener('offline', offline)
    window.addEventListener('beforeunload', leave)
    document.addEventListener('visibilitychange', visible)
    void this.refresh()
    return () => {
      controller.abort()
      this.controller = undefined
      this.active = undefined
      this.journal.cancel()
      window.clearInterval(timer)
      window.removeEventListener('online', this.refresh)
      window.removeEventListener('offline', offline)
      window.removeEventListener('beforeunload', leave)
      document.removeEventListener('visibilitychange', visible)
    }
  }
  forget() {
    this.journal.clear()
    this.imports.clear()
  }
  refresh = () => {
    if (!this.controller) return Promise.resolve()
    this.offline = false
    this.pull = true
    return this.flush()
  }
  set<K extends Entity>(entity: K, key: string, value: Values[K] | null) {
    const id = slot(entity, key)
    const previous = this.queue.get(id)
    if (!previous?.flight && value === null && !this.rows.get(id)?.value) {
      this.queue.delete(id)
      this.publish(true)
      return
    }
    const base_version = previous?.base_version ?? this.rows.get(id)?.version ?? 0
    const edit = { ...previous, entity, key, base_version, value, changed: !!previous?.flight }
    this.queue.set(id, edit)
    this.publish(true)
    void this.flush()
  }
  resolve(change: Pending, keep: boolean) {
    const id = idOf(change)
    if (this.queue.get(id) !== change || !change.conflict) return
    this.queue.delete(id)
    if (keep) this.set(change.entity, change.key, change.value)
    else this.publish(true)
  }
  // A successful add and the consumption of its exact draft share a revision.
  consumed(code: string, draftVersion: number, revision: number) {
    const id = slot('draft', code)
    if (this.rows.get(id)?.version === draftVersion) {
      this.rows.set(id, { entity: 'draft', key: code, version: revision, value: null })
      this.publish()
    }
    void this.refresh()
  }
  flush() {
    if (this.active) return this.active
    const signal = this.controller?.signal
    if (!signal || this.offline) return Promise.resolve()
    const job = this.run(signal).catch(() => {
      if (!signal.aborted) { this.offline = true; this.publish() }
    }).finally(() => {
      if (this.active !== job) return
      this.active = undefined
      if (!this.offline && (this.pull || this.next())) void this.flush()
    })
    this.active = job
    return job
  }
  private next() { return [...this.queue.values()].find(item => !item.conflict) }
  private async read(signal: AbortSignal) {
    let cursor = this.cursor
    let rows = new Map(this.rows)
    for (;;) {
      const page = await getChanges(this.csrf, cursor, signal)
      signal.throwIfAborted()
      if (page.reset) rows = new Map()
      for (const change of page.changes) {
        const key = idOf(change)
        const old = rows.get(key)
        if (!old || old.version < change.version) rows.set(key, change)
      }
      cursor = page.cursor
      if (!page.more) break
    }
    // Never expose a partial refresh or move the cursor on a failed page.
    this.rows = rows
    this.cursor = cursor
    this.publish()
  }
  private async run(signal: AbortSignal) {
    if (!this.restored) {
      const edits: Pending[] = await this.journal.read().catch(() => {
        if (!signal.aborted) this.journal.clear()
        return []
      })
      signal.throwIfAborted()
      for (const edit of edits) this.queue.set(idOf(edit), edit)
      this.restored = true
    }
    while (!signal.aborted && !this.offline) {
      if (this.pull) {
        this.pull = false
        await this.read(signal)
        continue
      }
      const pending = this.next()
      if (!pending) return
      const { entity, key, value, base_version } = pending
      const id = idOf(pending)
      if (!pending.flight) {
        pending.flight = { entity, key, value, base_version, request_id: newId() }
        pending.changed = false
        this.publish(true)
      }
      try {
        const { change, revision } = await writeChange(this.csrf, pending.flight, signal)
        signal.throwIfAborted()
        const latest = this.queue.get(id)!
        // Keep reference identity on our own echo so the picker and mark
        // editor retain their undo stack. Replays may contain a newer value.
        if (change.version === revision && pending.flight.value !== null && change.value !== null) {
          const sent = pending.flight.value
          const saved = 'updatedAt' in change.value ? { ...sent, updatedAt: change.value.updatedAt } : sent
          this.rows.set(id, { ...change, value: saved } as Change)
        } else this.rows.set(id, change)
        if (latest.changed) {
          this.queue.set(id, { entity, key, value: latest.value, base_version: revision })
        } else this.queue.delete(id)
      } catch (error) {
        signal.throwIfAborted()
        if (!(error instanceof SyncError) || !permanent.includes(error.code)) throw error
        const latest = this.queue.get(id)!
        this.queue.set(id, { ...latest, conflict: error.code })
        this.pull = true
        // Compare against a fresh server value, never the stale baseline.
        void this.journal.save([...this.queue.values()]).catch(() => { this.volatile = true })
        continue
      }
      this.publish(true)
    }
  }
}
