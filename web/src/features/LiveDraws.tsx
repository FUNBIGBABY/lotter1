import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { App } from '../App'
import type { ReadonlyDataset } from '../data/draws'
import type { AccountIdentity } from './AccountAccess'
import { initialClock, watchIssues } from '../data/issueClock'
import { IssueWriteError } from '../data/drawApi'
import { HistoryOnly } from './HistoryOnly'
import type { ChartView } from './useAnalysis'
import type { Mark } from '../domain/marks'
import type { History } from '../domain/picker'
import { accountEnabled, assistantEnabled, personal } from '../trialModes'

export type LiveReturn = ChartView & {
  source: ReadonlyDataset['source']
  temporary?: { lastCode: string; draft: History; marks: readonly Mark[] }
}
type StartReplay = (code: string, bookmark: LiveReturn) => void
const AccountAccess = accountEnabled && !personal ? lazy(() => import('./AccountAccess')) : null
const PersonalAccess = personal ? lazy(() => import('./PersonalAccess')) : null
type Hold = 'saving' | 'unsaved' | null
export type IssueSession = {
  readonly: boolean
  locked: boolean
  message: string
  refresh: () => void
  guard: (code: string) => void
  report: (hold: Hold) => void
  proceed?: () => void
  checking: boolean
  assistantChanged?: boolean
  accountAnchor?: (element: HTMLSpanElement | null) => void
  identity?: AccountIdentity | null
  replay?: StartReplay
  bookmark?: LiveReturn
  trial?: ReturnType<typeof import('../data/rolloverTrial').stage> & { advance: () => void }
}

type Props = {
  initial: ReadonlyDataset
  retry: () => void
  trial?: typeof import('../data/rolloverTrial')
  replay?: StartReplay
  bookmark?: LiveReturn
}

export function LiveDraws({ initial, retry, trial, replay, bookmark }: Props) {
  const [clock, setClock] = useState(() => initialClock(initial))
  const [data, setData] = useState(initial)
  const [hold, setHold] = useState<Hold>(null)
  const [anchor, setAnchor] = useState<HTMLSpanElement | null>(null)
  const [identity, setIdentity] = useState<AccountIdentity | null>(null)
  const accountPending = useRef<(() => boolean) | null>(null)
  const watcher = useRef<ReturnType<typeof watchIssues> | null>(null)

  useEffect(() => {
    const active = watchIssues(initial, setClock)
    watcher.current = active
    return () => {
      watcher.current = null
      active.stop()
    }
  }, [initial])

  // Keep the old workspace mounted until writes have settled. Its write guard
  // already sees the incoming issue even while the old draft is being flushed.
  const incoming = clock.data
  const switching = incoming.next?.code !== data.next?.code
  useLayoutEffect(() => {
    if (incoming === data || (switching && hold)) return
    setData(incoming)
  }, [incoming, data, hold, switching])

  const refresh = useCallback(() => { void watcher.current?.refresh() }, [])
  const locked = clock.expired || switching
  const session: IssueSession = {
    locked, readonly: locked || !!clock.error, refresh, report: setHold,
    assistantChanged: assistantEnabled &&
      (initial.next?.code !== data.next?.code || initial.generation !== data.generation),
    accountAnchor: AccountAccess || PersonalAccess ? setAnchor : undefined,
    identity,
    checking: clock.checking,
    guard(code) {
      if (!watcher.current) throw new IssueWriteError('请等待期次重新核实。')
      watcher.current.guard(code)
    },
    message: clock.expired ? '已截止 · 号码单只读。' + (clock.error || '正在核实下一期安排。')
      : clock.error ? clock.error + (data.next ? '暂时无法修改号码单。' : '')
        : switching ? '已更新期次，正在保存原期记录。' : '',
  }

  if (import.meta.env.MODE !== 'guest' && trial) session.trial = { ...trial.stage(), advance: () => {
    if (trial.advance()) refresh()
  } }

  if (bookmark?.source === data.source && initial.next?.code === data.next?.code) {
    session.bookmark = bookmark
  }
  if (replay && data.canReplay && !switching) session.replay = (code, current) => {
    if (hold === 'saving') return
    if (((hold === 'unsaved' && !current.temporary) || accountPending.current?.()) &&
      !window.confirm('本期还有未保存的更改，继续会丢失这些更改。仍要进入回放吗？')) return
    // Cancel even a stalled heartbeat before giving control to the replay reader.
    watcher.current?.stop()
    replay(code, current)
  }

  if (switching && hold === 'unsaved') {
    session.message = (incoming.next ? '可进入第 ' + incoming.next.code + ' 期。' : '期次已更新。') +
      '本页还有未保存的内容，请先处理或确认离开。'
    session.proceed = () => {
      if (!window.confirm('继续会丢失本页尚未保存的内容，已保存的记录不受影响。继续吗？')) return
      setHold(null)
      setData(incoming)
    }
  }

  const workspace = (current: IssueSession) => data.history.length
    ? <App key={data.next?.code ?? 'trial'} data={data} session={current} retry={!data.next ? retry : undefined} />
    : <HistoryOnly data={data} retry={retry} />

  // The personal entry never mounts a guest workspace while acquiring or
  // rechecking its local session.
  if (PersonalAccess) return <Suspense fallback={<main className="shell overview" role="status">正在打开个人模式…</main>}>
    <PersonalAccess leaveGuard={accountPending} anchor={anchor}
      issue={session.readonly ? undefined : data.next?.code} guard={session.guard}>
      {owner => workspace({ ...session, identity: owner })}
    </PersonalAccess>
  </Suspense>

  // Keep login above the issue-keyed workspace so that a rollover cannot
  // discard a pending challenge, nor can signing in replace a guest draft.
  return <>
    {workspace(session)}
    {AccountAccess && <Suspense fallback={null}><AccountAccess anchor={anchor} onRecheck={refresh}
      issue={session.readonly ? undefined : data.next?.code} guard={session.guard}
      onSession={setIdentity} leaveGuard={accountPending} /></Suspense>}
  </>
}
