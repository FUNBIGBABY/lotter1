import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { RefreshCw } from 'lucide-react'
import { getSession } from '../data/authApi'
import { SyncReplica } from '../data/syncReplica'
import type { AccountIdentity } from './AccountAccess'
import { PersonalMigration } from './PersonalMigration'
import { live } from '../trialModes'
import './account.css'
import './accountHistory.css'
import './personal.css'

type Props = {
  children: (owner: AccountIdentity) => ReactNode
  leaveGuard: RefObject<(() => boolean) | null>
  anchor: HTMLElement | null
  issue?: string
  guard: (issue: string) => void
}

export default function PersonalAccess({ children, leaveGuard, anchor, issue, guard }: Props) {
  const binding = useRef<AccountIdentity | null>(null)
  const [owner, setOwner] = useState<AccountIdentity | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useLayoutEffect(() => {
    // Keep the guard during a failed recheck: unsent changes can still
    // belong to the previous session until the service confirms its identity.
    const pending = () => {
      const sync = binding.current?.sync
      return !!(sync?.getSnapshot().pending || sync?.pendingSheet || sync?.imports.volatile)
    }
    function leave(event: BeforeUnloadEvent) {
      if (!pending()) return
      event.preventDefault()
      event.returnValue = true
    }
    leaveGuard.current = pending
    window.addEventListener('beforeunload', leave)
    return () => {
      leaveGuard.current = null
      window.removeEventListener('beforeunload', leave)
    }
  }, [leaveGuard])

  useLayoutEffect(() => owner?.sync.start('write'), [owner])

  useEffect(() => {
    const controller = new AbortController()
    let reading = false
    function suspend() {
      controller.abort()
      setOwner(null)
      setFailed(true)
    }
    async function read() {
      if (controller.signal.aborted || reading) return
      reading = true
      try {
        const current = await getSession(controller.signal)
        if (controller.signal.aborted) return
        if (binding.current?.csrf !== current.csrf) {
          binding.current?.sync.forget()
          binding.current = { ...current, sync: new SyncReplica(current.csrf), justSignedIn: false }
        }
        setOwner(binding.current)
      } catch {
        if (!controller.signal.aborted) suspend()
      } finally {
        reading = false
      }
    }
    const visible = () => { if (!document.hidden) void read() }
    const restored = (event: PageTransitionEvent) => { if (event.persisted) void read() }
    const start = window.setTimeout(read, 0)
    document.addEventListener('visibilitychange', visible)
    window.addEventListener('focus', visible)
    window.addEventListener('pageshow', restored)
    window.addEventListener('shicai-session-stale', suspend)
    window.addEventListener('shicai-account-paused', suspend)
    return () => {
      window.clearTimeout(start)
      controller.abort()
      document.removeEventListener('visibilitychange', visible)
      window.removeEventListener('focus', visible)
      window.removeEventListener('pageshow', restored)
      window.removeEventListener('shicai-session-stale', suspend)
      window.removeEventListener('shicai-account-paused', suspend)
    }
  }, [attempt])

  if (owner) return <Fragment key={owner.csrf}>
    {children(owner)}
    {!live && <PersonalMigration anchor={anchor} owner={owner} issue={issue} guard={guard} />}
  </Fragment>
  return <main className="shell surface personal-connect">
    <h1>拾彩 · 个人模式</h1>
    {failed ? <>
      <p role="alert">{live ? '未能核实真实开奖个人库。请确认已启动真实开奖服务，并允许此网站使用 Cookie。'
        : '未能连接个人模式。请确认本机个人服务正在运行，并允许此网站使用 Cookie。'}</p>
      <button className="primary" onClick={() => { setFailed(false); setAttempt(n => n + 1) }}>
        <RefreshCw size={16} />重新连接
      </button>
    </> : <p role="status">正在连接本机个人服务…</p>}
  </main>
}
