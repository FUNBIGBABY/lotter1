import { useLayoutEffect, useRef, useState } from 'react'
import { Cloud, HardDrive, RefreshCw } from 'lucide-react'
import type { DrawDataset } from '../data/draws'
import { getSheet, SheetFailure, writeSheet, type AccountSheet, type SheetChange } from '../data/sheetApi'
import { newId, saveEntry, type Entry } from '../domain/book'
import { createHistory, type History } from '../domain/picker'
import { AccountHistory } from './AccountHistory'
import type { IssueSession } from './LiveDraws'
import { useBook, type BookControls } from './useBook'

type Operation = { change: SheetChange; draft?: History }
type State = {
  sheet?: AccountSheet
  pending?: Operation
  removed?: Entry
  problem?: string
  blocked?: boolean
  loading?: boolean
  saving?: boolean
}

// Only confirmed picks belong to the account. The local hook continues to own
// the scratch row, favorites and guest sheet. Never pass a combined book to it.
export function useAccountBook(data: DrawDataset, session?: IssueSession): BookControls {
  const local = useBook(data, session)
  const csrf = session?.identity?.csrf
  const code = data.next.code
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
      if (!request.signal.aborted) setState({ sheet })
    } catch {
      if (!request.signal.aborted) setState(previous => ({
        sheet: previous.sheet, problem: '未能读取最新号码单，请检查网络后重试。', blocked: true,
      }))
    } finally {
      if (active.current === request) active.current = null
    }
  }

  useLayoutEffect(() => {
    setDevice(false)
    setState({})
    if (csrf) void load(csrf)
    return () => {
      active.current?.abort()
      active.current = null
    }
  }, [csrf, code])

  if (!csrf) return local
  const { sheet, pending, removed, problem, loading, saving } = state
  const busy = !!(local.blocked || saving)
  const unavailable = !!(!sheet || loading || saving || pending || state.blocked)
  const destinations = <div className="sheet-destinations">
    <div role="group" aria-label="保存位置">
      <button aria-pressed={!device} disabled={busy} onClick={() => setDevice(false)}>
        <Cloud size={15} />账号号码单
      </button>
      <button aria-pressed={device} disabled={busy || !!pending} onClick={() => setDevice(true)}>
        <HardDrive size={15} />本机号码单
      </button>
    </div>
    <span>{device ? '仅保存在当前浏览器' : '确认后可跨设备查看，草稿仍在本机'}</span>
    {!device && <button className="sheet-refresh" aria-label="刷新账号号码单" title="刷新账号号码单"
      disabled={busy || loading || !!pending} onClick={() => void load(csrf)}><RefreshCw size={15} /></button>}
    <AccountHistory key={csrf} csrf={csrf} history={data.history} demo={data.source !== 'snapshot'} />
  </div>
  if (device) return { ...local, destinations }

  const book = { ...local.book, picks: sheet?.picks ?? [], version: sheet?.version ?? 0 }
  const readonly = local.readonly || !!sheet?.closed
  async function send(operation: Operation): Promise<string> {
    if (!csrf || active.current || busy || !sheet) return '请等待号码单更新'
    if (local.warning) return '请先处理本机保存提示'
    if (!pending) {
      if (unavailable || readonly) return '请先核实本期号码单'
      try { session?.guard(code) } catch {
        session?.refresh()
        return '本期已截止或待核实，请稍后查看'
      }
    }
    const { change, draft } = operation
    const request = new AbortController()
    active.current = request
    setState({ sheet, saving: true })
    try {
      const result = await writeSheet(code, csrf, change, request.signal)
      if (request.signal.aborted) return '登录状态已变化'
      // A replay may return a newer sheet. Never reconstruct it from the old request.
      const deleted = change.action === 'remove' && result.sheet.version === sheet.version + 1
        ? sheet.picks.find(entry => entry.id === change.id) : undefined
      setState({ sheet: result.sheet, removed: deleted })
      if (draft && draft === local.history) local.change(createHistory())
      if (result.sheet.closed) session?.refresh()
      return ''
    } catch (error) {
      if (request.signal.aborted) return '登录状态已变化'
      if (!(error instanceof SheetFailure) || error.code === 'SHEET_UNAVAILABLE') {
        const message = '尚未收到保存结果。重试同一次操作不会重复加入。'
        setState({ sheet, pending: operation, problem: message })
        return message
      }
      if (error.code === 'ISSUE_CLOSED' || error.code === 'SCHEDULE_UNKNOWN') session?.refresh()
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
  </div> : loading ? <div className="sheet-loading" role="status">正在读取账号号码单…</div> : null

  return {
    ...local, destinations, book, readonly, blocked: busy, dirty: local.dirty || !!pending,
    remote: {
      title: '账号号码单', confirmLabel: '加入账号号码单', unavailable, notice, saving: !!saving,
      info: '点击试选或收藏会将这注号码复制到本机',
    },
    issueError: '',
    async confirm() {
      const next = saveEntry(book, local.history.present)
      if (typeof next === 'string') return next
      return send({ change: { ...start(), action: 'add', entry: next.picks.at(-1)! }, draft: local.history })
    },
    async edit(entry) {
      const next = saveEntry(book, { pick: entry, origin: entry.origin }, entry.id)
      if (typeof next === 'string') return next
      return send({ change: { ...start(), action: 'edit', entry } })
    },
    remove(id, scope) {
      if (scope === 'favorites') return local.remove(id, scope)
      return send({ change: { ...start(), action: 'remove', id } })
    },
    removal: removed ? { scope: 'sheet', picks: [removed] }
      : local.removal?.scope === 'favorites' ? local.removal : null,
    undoRemoval() {
      if (removed) return send({ change: { ...start(), action: 'add', entry: removed } })
      if (local.removal?.scope === 'favorites') return local.undoRemoval()
    },
  }
}
