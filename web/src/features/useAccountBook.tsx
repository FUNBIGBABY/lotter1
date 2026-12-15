import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Cloud, HardDrive, RefreshCw, UserRound } from 'lucide-react'
import type { DrawDataset } from '../data/draws'
import { candidateChange, getSheet, SheetFailure, writeSheet, type AccountSheet, type SheetChange } from '../data/sheetApi'
import { emptyBook, hasDraft, newId, saveEntry, saveFavorite, type Entry, type Favorite } from '../domain/book'
import { historyRemoved, slot, type SyncReplica } from '../data/syncReplica'
import { OlderDrafts, SyncNotice } from './SyncNotice'
import type { AnalysisSync } from './useAnalysis'
import { createHistory, type History } from '../domain/picker'
import { conversations, personal as personalMode } from '../trialModes'
import { AccountHistory } from './AccountHistory'
import type { IssueSession } from './LiveDraws'
import { useBook, type BookControls } from './useBook'

type Operation = { change: SheetChange }
const title = personalMode ? '个人号码单' : '账号号码单'
type State = {
  sheet?: AccountSheet
  pending?: Operation
  removed?: Entry
  problem?: string
  blocked?: boolean
  loading?: boolean
  saving?: boolean
}

const noSync = () => undefined
const noSubscription = () => noSync

// Favorites and archived analyses stay available even when no issue is open.
export function usePersonalRecords(sync?: SyncReplica, code?: string) {
  const snapshot = useSyncExternalStore(sync?.subscribe ?? noSubscription, sync?.getSnapshot ?? noSync)
  if (!sync || !snapshot) return
  const favorites: Favorite[] = []
  const records: AnalysisSync['records'][number][] = []
  const older = []
  for (const change of snapshot.items.values()) {
    if (!change.value) continue
    if (change.entity === 'favorite') favorites.push({ ...change.value, id: change.key })
    if (change.entity === 'analysis') records.push({ ...change.value, target: change.key, version: change.version })
    if (change.entity === 'draft' && change.key !== code && !change.key.includes(':')) {
      older.push({ code: change.key, draft: change.value })
    }
  }
  const current = code ? snapshot.items.get(slot('analysis', code)) : undefined
  const analysis: AnalysisSync = {
    loading: snapshot.loading, records, locked: current?.entity === 'analysis' && current.historyDeleted,
    status: !code || !snapshot.pendingKeys.has(slot('analysis', code)) ? 'ready'
      : snapshot.status === 'offline' ? 'offline'
      : snapshot.conflicts.some(c => c.local.entity === 'analysis' && c.local.key === code) ? 'conflict' : 'saving',
    save: ({ target, marks, startCode, endCode, connected }) => {
      sync.set('analysis', target, marks.length
        ? { marks, startCode, endCode, connected, updatedAt: Date.now() } : null)
    },
  }
  return { sync, snapshot, favorites, analysis, older, notice: <SyncNotice sync={sync} /> }
}

// The two destinations never share a draft, undo stack, favorite or analysis.
export function useAccountBook(data: DrawDataset, session?: IssueSession): BookControls {
  const local = useBook(data, session)
  const csrf = session?.identity?.csrf
  const sync = session?.identity?.sync
  const code = data.next.code
  const personal = usePersonalRecords(sync, code)
  const snapshot = personal?.snapshot
  const row = snapshot?.items.get(slot('draft', code))
  const draft = row?.entity === 'draft' ? row.value : null
  const [history, setHistory] = useState(() => createHistory())
  const [undo, setUndo] = useState<Favorite | null>(null)
  // A draft for the new issue may have arrived before this picker mounted.
  const last = useRef<typeof draft>(null)
  const sessionKey = useRef(csrf)
  useLayoutEffect(() => {
    if (sessionKey.current !== csrf || last.current !== draft) {
      sessionKey.current = csrf
      last.current = draft
      const fresh = createHistory()
      if (draft) fresh.present = draft
      setHistory(fresh)
      setUndo(null)
    }
  }, [csrf, draft])
  const [device, setDevice] = useState(false)
  const [state, setState] = useState<State>({})
  const active = useRef<AbortController | null>(null)

  async function load(token: string) {
    if (active.current) return
    const request = new AbortController()
    active.current = request
    setState(previous => ({ sheet: previous.sheet, loading: true }))
    try {
      const sheet = await getSheet(code, token, request.signal)
      if (request.signal.aborted) return
      const pending = sync?.pendingSheet
      if (pending && pending.code === code && !sheet.closed) {
        setState({ sheet, pending, problem: '上次号码单操作尚未确认。可按原请求重试，不会重复写入。' })
      } else {
        if (sync) sync.pendingSheet = undefined
        setState({ sheet })
      }
    } catch {
      if (!request.signal.aborted) setState(previous => ({
        sheet: previous.sheet, problem: '未能读取最新号码单，请检查网络后重试。', blocked: true,
      }))
    } finally {
      if (active.current === request) active.current = null
    }
  }

  useLayoutEffect(() => {
    setDevice(!!(session?.identity?.justSignedIn && local.book.draft))
    setState({})
    if (csrf) void load(csrf)
    return () => {
      active.current?.abort()
      active.current = null
    }
  }, [csrf, code])

  const remoteVersion = snapshot?.items.get(slot('sheet', code))?.version
  useEffect(() => {
    if (csrf && remoteVersion && state.sheet && remoteVersion > state.sheet.version &&
      !state.loading && !state.saving && !state.problem) void load(csrf)
  }, [csrf, remoteVersion, state])

  if (!csrf || !sync || !snapshot || !personal) return local
  const { sheet, pending, removed, problem, loading, saving } = state
  const deleted = historyRemoved(snapshot.items, code)
  const busy = !!saving || (snapshot.loading && snapshot.status !== 'offline')
  const unavailable = !!(deleted || !sheet || loading || saving || pending || state.blocked || snapshot.loading || snapshot.status !== 'ready')
  const syncing = snapshot.status === 'saving'
  const { favorites, analysis, notice: syncNotice } = personal
  const older = personal.older.filter(item => data.history.some(draw => draw.code === item.code))
  const message = snapshot.status === 'offline' ? '等待重新连接' : snapshot.loading ? '正在读取记录'
    : snapshot.status === 'conflict' ? '请处理同步冲突' : syncing ? '正在同步…' : '草稿、收藏和标记已同步'
  const destinations = <div className="sheet-destinations">
    <div role="group" aria-label="保存位置">
      <button aria-pressed={!device} disabled={!!saving || local.blocked || local.dirty} onClick={() => setDevice(false)}>
        {personalMode ? <UserRound size={15} /> : <Cloud size={15} />}{title}
      </button>
      <button aria-pressed={device} disabled={!!saving || !!pending} onClick={() => setDevice(true)}>
        <HardDrive size={15} />本机号码单
      </button>
    </div>
    <span data-testid="sync-status" role="status">{device
      ? personalMode ? '仅存当前浏览器。使用助手请切回个人号码单。' : '本机记录不会自动上传'
      : message}</span>
    {!device && <button className="sheet-refresh" aria-label={'刷新' + title} title={'刷新' + title}
      disabled={busy || loading || !!pending} onClick={() => { void sync.refresh(); void load(csrf) }}><RefreshCw size={15} /></button>}
    <AccountHistory key={csrf} csrf={csrf} sync={sync} history={data.history} demo={data.source !== 'snapshot'} />
  </div>
  if (device) return { ...local, destinations }

  const book = { ...emptyBook(code), picks: deleted ? [] : sheet?.picks ?? [],
    version: deleted ? remoteVersion! : sheet?.version ?? 0, favorites,
    draft: draft ? { ...draft, id: code } : null }
  const readonly = deleted || local.readonly || !!sheet?.closed
  function change(next: History) {
    if (busy || !sync || snapshot?.loading || local.locked || deleted) return
    const value = hasDraft(next.present) ? next.present : null
    last.current = value
    setHistory(next)
    sync.set('draft', code, value)
  }
  async function send(operation: Operation): Promise<string> {
    if (!csrf || !sync || active.current || busy || !sheet) return '请等待号码单更新'
    if (pending && pending !== operation) return '请先核实上次号码单操作'
    if (!pending) {
      if (unavailable || readonly) return '请先核实本期号码单'
      try { session?.guard(code) } catch {
        session?.refresh()
        return '本期已截止或待核实，请稍后查看'
      }
    }
    const { change } = operation
    sync.pendingSheet = { code, change }
    const request = new AbortController()
    active.current = request
    setState({ sheet, saving: true })
    try {
      const result = await writeSheet(code, csrf, change, request.signal)
      if (request.signal.aborted) return '会话状态已变化'
      sync.pendingSheet = undefined
      // A replay may return a newer sheet. Never reconstruct it from the old request.
      const deleted = change.action === 'remove' && result.sheet.version === sheet.version + 1
        ? sheet.picks.find(entry => entry.id === change.id) : undefined
      setState({ sheet: result.sheet, removed: deleted })
      if (change.action === 'add' && change.draft_version) sync.consumed(code, change.draft_version, result.revision)
      else void sync.refresh()
      if (result.sheet.closed) session?.refresh()
      return ''
    } catch (error) {
      if (request.signal.aborted) return '会话状态已变化'
      if (!(error instanceof SheetFailure) || error.code === 'SHEET_UNAVAILABLE') {
        const message = '尚未收到保存结果。重试同一次操作不会重复加入。'
        setState({ sheet, pending: operation, problem: message })
        return message
      }
      sync.pendingSheet = undefined
      if (error.code === 'ISSUE_CLOSED' || error.code === 'SCHEDULE_UNKNOWN') session?.refresh()
      if (error.code === 'DRAFT_CONFLICT') void sync.refresh()
      setState({ sheet, problem: error.message, blocked: !['DUPLICATE_PICK', 'INVALID_PICK'].includes(error.code) })
      return error.message
    } finally {
      if (active.current === request) active.current = null
    }
  }

  const start = () => ({ request_id: newId(), base_version: book.version })
  const notice = problem ? <div className="book-warning" data-testid="account-warning" role="alert">
    <p>{problem}</p>
    {pending ? <button disabled={busy} onClick={() => void send(pending)}>重试原操作</button>
      : state.blocked && <button disabled={busy} onClick={() => void load(csrf)}>载入最新号码单</button>}
  </div> : loading ? <div className="sheet-loading" role="status">正在读取{title}…</div> : null

  return {
    ...local, book, history, change, readonly, locked: local.locked || deleted, blocked: busy || snapshot.loading,
    status: saving || syncing ? 'saving' : snapshot.loading ? 'loading' : 'saved',
    warning: false, dirty: !!pending || !!snapshot.pending, other: null,
    destinations: <>{destinations}{syncNotice}
      <OlderDrafts drafts={older} blocked={busy || readonly || snapshot.loading}
        copy={old => {
          if (!draft || window.confirm('替换当前草稿？原期草稿将继续保留。')) change(createHistory(old.pick, old.origin))
        }} remove={id => sync.set('draft', id, null)} />
    </>,
    remote: {
      analysis, syncNotice,
      title, confirmLabel: '加入' + title, unavailable, notice, saving: !!saving,
      info: personalMode ? '截止后可在个人历史查看，草稿不参与核对' : '截止后可在账号历史查看，草稿不参与核对',
    },
    issueError: '',
    async confirm() {
      const next = saveEntry(book, history.present)
      if (typeof next === 'string') return next
      if (!row?.version || snapshot.pending) return '请等待草稿同步'
      return send({ change: { ...start(), action: 'add', entry: next.picks.at(-1)!, draft_version: row.version } })
    },
    confirmCandidate: conversations ? async candidate => {
      const change = candidateChange(book, candidate)
      return typeof change === 'string' ? change : send({ change })
    } : undefined,
    async edit(entry) {
      const next = saveEntry(book, { pick: entry, origin: entry.origin }, entry.id)
      if (typeof next === 'string') return next
      return send({ change: { ...start(), action: 'edit', entry } })
    },
    async favorite(name, ticket, id) {
      const next = saveFavorite(book, name, ticket, id)
      if (typeof next === 'string') return next
      const saved = id ? next.favorites.find(f => f.id === id)! : next.favorites.at(-1)!
      sync.set('favorite', saved.id, { name: saved.name, reds: saved.reds, blue: saved.blue })
      setUndo(null)
      return ''
    },
    async remove(id, scope) {
      if (scope === 'favorites') {
        setUndo(favorites.find(f => f.id === id) ?? null)
        sync.set('favorite', id, null)
        return ''
      }
      setUndo(null)
      return send({ change: { ...start(), action: 'remove', id } })
    },
    removal: undo ? { scope: 'favorites', favorites: [undo] } : removed && !deleted ? { scope: 'sheet', picks: [removed] } : null,
    undoRemoval() {
      if (undo) {
        sync.set('favorite', undo.id, { name: undo.name, reds: undo.reds, blue: undo.blue })
        setUndo(null)
        return
      }
      if (removed) return send({ change: { ...start(), action: 'add', entry: removed } })
    },
  }
}
