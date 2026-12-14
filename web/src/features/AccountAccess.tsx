import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { SyncReplica } from '../data/syncReplica'
import { discardAccountJournals, hasPendingSync } from '../data/pendingSync'
import { createPortal } from 'react-dom'
import { CircleUserRound, FileInput, HardDrive, ListChecks, LogOut, Mail, NotebookPen, ShieldCheck, X } from 'lucide-react'
import { GuestImport, ImportedDrafts } from './GuestImport'
import { ImportReceipt } from './ImportReceipt'
import { Dialog } from './PreviewDialog'
import {
  AuthFailure, getSession, logout, register, sendCode, verifyCode, type AuthSession,
} from '../data/authApi'
import './account.css'
import './accountHistory.css'

export type AccountIdentity = AuthSession & { sync: SyncReplica; justSignedIn: boolean }
type Props = {
  anchor: HTMLElement | null
  onRecheck: () => void
  onSession: (user: AccountIdentity | null) => void
  leaveGuard: RefObject<(() => boolean) | null>
  issue?: string
  guard: (issue: string) => void
}
type Step = { kind: 'email' } | { kind: 'code'; id: string; expires: number } |
  { kind: 'create'; token: string }
type Action = 'send' | 'verify' | 'create' | 'logout' | 'switch'
const titles = { email: '邮箱登录', code: '输入验证码', create: '创建拾彩账号' }
const stageNotes = {
  off: '账号已暂停，当前仅使用本机记录。',
  login: '仅开放登录。新记录保存在本机。',
  import: '可手动导入本机记录。日常选号仍保存在本机。',
  write: '账号同步已开放。',
}
const remaining = (deadline: number, now: number) => Math.max(0, Math.ceil((deadline - now) / 1000))

// Keep the dialog above the issue-keyed workspace. Only its trigger moves when
// the chart switches issues while a visitor is checking their mailbox.
export default function AccountAccess({ anchor, onRecheck, onSession, issue, guard, leaveGuard }: Props) {
  const [session, setSession] = useState<(AuthSession & { sync?: SyncReplica }) | null>(null)
  const binding = useRef<{ token: string; sync: SyncReplica } | null>(null)
  const [offline, setOffline] = useState(false)
  const [notice, setNotice] = useState('')
  const [open, setOpen] = useState(false)
  const [panel, setPanel] = useState<{ token: string; kind: 'auto' | 'manual' | 'copies' | 'receipt' } | null>(null)
  const [step, setStep] = useState<Step>({ kind: 'email' })
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<Action | null>(null)
  const [cooldown, setCooldown] = useState({ email: '', until: 0 })
  const [now, setNow] = useState(Date.now)
  const dialog = useRef<HTMLDialogElement>(null)
  const reading = useRef<AbortController | null>(null)
  const writing = useRef<AbortController | null>(null)
  const channel = useRef<BroadcastChannel | null>(null)
  const pendingRefresh = useRef(false)
  const account = session?.email
  const token = account && session?.csrf
  const stage = session?.stage
  const paused = stage === 'off'
  const sync = session?.sync
  const [withRetry, setWithRetry] = useState(false)
  useEffect(() => {
    let active = true
    setWithRetry(false)
    if (open && sync) void sync.imports.restore().then(batch => { if (active) setWithRetry(!!batch) })
    return () => { active = false }
  }, [open, sync])
  const signedIn = useRef('')
  const preview = panel?.kind === 'auto' || panel?.kind === 'manual'
  const mode = stage === 'write' || (stage === 'import' && preview) ? stage : undefined
  useLayoutEffect(() => {
    if (mode) return sync?.start(mode)
  }, [sync, mode])
  useLayoutEffect(() => {
    onSession(sync && session?.stage === 'write'
      ? { ...session, sync, justSignedIn: signedIn.current === session.csrf } : null)
  }, [onSession, sync, session])

  // Suspending sync must not remove the warning when the only copy of an
  // edit is still in memory. Entering replay also unmounts this component.
  useLayoutEffect(() => {
    function pending() {
      const replica = binding.current?.sync
      return !!(replica?.getSnapshot().pending || replica?.pendingSheet || replica?.imports.volatile)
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

  function forget() {
    binding.current?.sync.forget()
    binding.current = null
    discardAccountJournals()
  }

  function accept(current: AuthSession) {
    // A paused session has an exit-only token. Never use that token to
    // restore a journal, or treat its masked identity as a logout.
    if (current.stage === 'off') return setSession(current)
    if (!current.email || (binding.current && binding.current.token !== current.csrf)) forget()
    if (current.email && !binding.current) {
      binding.current = { token: current.csrf, sync: new SyncReplica(current.csrf) }
    }
    setSession({ ...current, sync: current.stage !== 'login' ? binding.current?.sync : undefined })
  }
  const retryIn = cooldown.email === email.trim() ? remaining(cooldown.until, now) : 0
  const expiresIn = step.kind === 'code' ? remaining(step.expires, now) : 0

  function reset() {
    setStep({ kind: 'email' })
    setCode('')
    setEmail('')
    setError('')
    setBusy(null)
    setCooldown({ email: '', until: 0 })
  }

  function finish(message: string, switchAccount = false) {
    reset()
    setOpen(switchAccount)
    setNotice(message)
    onRecheck()
  }

  async function refresh(previous = session) {
    if (writing.current) {
      pendingRefresh.current = true
      return
    }
    reading.current?.abort()
    const request = new AbortController()
    reading.current = request
    try {
      const current = await getSession(request.signal)
      if (request.signal.aborted) return
      accept(current)
      setOffline(false)
      if (previous && current.stage !== previous.stage) {
        signedIn.current = ''
        setPanel(null)
        finish(stageNotes[current.stage])
      } else if (previous && (current.email !== previous.email ||
        (current.email && current.csrf !== previous.csrf))) {
        setPanel(null)
        finish(current.email ? '登录账号已更新' : '登录已失效，本机记录已保留')
      }
    } catch (reason) {
      if (request.signal.aborted) return
      if (reason instanceof AuthFailure && reason.code === 'ACCOUNT_PAUSED') suspend()
      setOffline(true)
    } finally {
      if (reading.current === request) reading.current = null
    }
  }

  function suspend(message = '账号功能正在调整，已切回本机记录。') {
    signedIn.current = ''
    setSession(null)
    setPanel(null)
    finish(message)
  }

  const revalidate = useEffectEvent(() => {
    setNow(Date.now())
    void refresh()
  })
  useEffect(() => {
    const visible = () => { if (!document.hidden) revalidate() }
    const stale = () => {
      forget()
      suspend('登录状态已变更，正在重新核实。')
      revalidate()
    }
    const paused = () => {
      suspend()
      revalidate()
    }
    const restored = (e: PageTransitionEvent) => { if (e.persisted) revalidate() }
    try {
      channel.current = new BroadcastChannel('shicai-account')
      channel.current.onmessage = stale
    } catch { /* Visibility and focus still recheck sessions without a channel. */ }
    document.addEventListener('visibilitychange', visible)
    window.addEventListener('focus', visible)
    window.addEventListener('pageshow', restored)
    window.addEventListener('online', visible)
    window.addEventListener('shicai-session-stale', stale)
    window.addEventListener('shicai-account-paused', paused)
    const start = window.setTimeout(visible, 0)
    const poll = window.setInterval(visible, 30000)
    return () => {
      window.clearTimeout(start)
      window.clearInterval(poll)
      reading.current?.abort()
      writing.current?.abort()
      channel.current?.close()
      document.removeEventListener('visibilitychange', visible)
      window.removeEventListener('focus', visible)
      window.removeEventListener('pageshow', restored)
      window.removeEventListener('online', visible)
      window.removeEventListener('shicai-session-stale', stale)
      window.removeEventListener('shicai-account-paused', paused)
    }
  }, [])

  useLayoutEffect(() => {
    const panel = dialog.current
    if (!open || !panel) return
    panel.showModal()
    return () => panel.close()
  }, [open])
  useLayoutEffect(() => {
    if (open) dialog.current?.querySelector<HTMLElement>('[data-initial]')?.focus()
  }, [open, step, account, offline])
  useEffect(() => {
    if (!open || (!retryIn && !expiresIn)) return
    const tick = window.setTimeout(() => setNow(Date.now()), 1000)
    return () => window.clearTimeout(tick)
  }, [open, retryIn, expiresIn, now])
  useEffect(() => {
    if (!notice) return
    const timeout = window.setTimeout(() => setNotice(''), 3200)
    return () => window.clearTimeout(timeout)
  }, [notice])

  function cancel() {
    writing.current?.abort()
    writing.current = null
    pendingRefresh.current = false
    finish('')
    if (busy) void refresh()
  }

  async function perform(action: Action) {
    if (!session || writing.current || offline) return
    if ((action === 'logout' || action === 'switch') &&
      (leaveGuard.current?.() || hasPendingSync()) &&
      !window.confirm('仍有未同步的修改，退出会清除这个标签页的待同步记录。确认退出吗？')) return
    const address = email.trim()
    if (action === 'send' && retryIn) return
    if (action === 'send' && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)) return setError('请检查邮箱地址。')
    if (action === 'verify' && (step.kind !== 'code' || !step.id)) return
    if (action === 'verify' && code.length !== 6) return setError('请输入 6 位数字验证码。')
    reading.current?.abort()
    const request = new AbortController()
    writing.current = request
    const { signal } = request
    let latest = session
    setError('')
    setBusy(action)
    try {
      if (action === 'send') {
        const result = await sendCode(address, session.csrf, signal)
        if (signal.aborted) return
        const time = Date.now()
        setNow(time)
        setEmail(address)
        setCode('')
        setCooldown({ email: address, until: time + result.resendIn * 1000 })
        setStep({ kind: 'code', id: result.challengeId, expires: time + result.expiresIn * 1000 })
        return
      }
      let next: AuthSession
      if (action === 'verify' && step.kind === 'code') {
        const result = await verifyCode(step.id, code, session.csrf, signal)
        if (signal.aborted) return
        setCode('')
        if ('registrationToken' in result) {
          setStep({ kind: 'create', token: result.registrationToken })
          return
        }
        next = result.session
      } else if (action === 'create' && step.kind === 'create') {
        next = await register(step.token, session.csrf, signal)
      } else if (action === 'logout' || action === 'switch') {
        next = await logout(session.csrf, signal)
      } else return
      if (signal.aborted) return
      latest = next
      signedIn.current = next.email && next.stage === 'write' ? next.csrf : ''
      if (next.email && (next.stage === 'write' || next.stage === 'import')) setPanel({ token: next.csrf, kind: 'auto' })
      if (next.stage === 'off') forget()
      accept(next)
      channel.current?.postMessage('refresh')
      finish(action === 'switch' ? '' : next.email
        ? next.stage === 'write' ? '已登录' : stageNotes[next.stage]
        : '已退出登录', action === 'switch')
    } catch (failure) {
      if (signal.aborted) return
      const reason = failure instanceof AuthFailure ? failure : null
      setError(reason?.message ?? '暂时无法连接账号服务，请稍后重试。')
      if (reason?.retryAfter !== undefined) {
        const time = Date.now()
        setNow(time)
        setCooldown({ email: address, until: time + reason.retryAfter * 1000 })
      }
      if (reason?.code === 'REGISTRATION_EXPIRED') setStep({ kind: 'email' })
      if (step.kind === 'code' && reason?.code === 'DELIVERY_FAILED') {
        // Reissuing consumes the previous code even if delivery then fails.
        setCode('')
        setStep({ kind: 'code', id: '', expires: 0 })
      } else if (action === 'verify') {
        setCode('')
        if (reason?.code === 'CODE_EXPIRED' || reason?.code === 'CODE_USED' || reason?.code === 'RATE_LIMITED') {
          if (reason.retryAfter === undefined) setCooldown({ email: '', until: 0 })
          setStep({ kind: 'code', id: '', expires: 0 })
        } else dialog.current?.querySelector('input')?.focus()
      }
      if (!reason || ['SESSION_CHANGED', 'AUTH_UNAVAILABLE', 'CODE_USED'].includes(reason.code)) {
        pendingRefresh.current = true
      }
    } finally {
      if (writing.current === request) {
        writing.current = null
        setBusy(null)
        if (pendingRefresh.current) {
          pendingRefresh.current = false
          // Refocusing during a write can queue a check against a new identity.
          void refresh(latest)
        }
      }
    }
  }

  const action = step.kind === 'email' ? 'send' : step.kind === 'code' ? 'verify' : 'create'
  function show(kind: 'manual' | 'copies' | 'receipt') {
    if (!token) return
    setOpen(false)
    setPanel({ token, kind })
  }
  return <>
    {anchor && createPortal(<button type="button" className="account-entry" aria-haspopup="dialog"
      data-testid="account-stage" data-stage={stage} title={stage && stageNotes[stage]}
      aria-label={paused ? '账号已暂停' : account ? '我的账号' : '登录'} onClick={() => {
        setNotice('')
        setPanel(null)
        setOpen(true)
        void refresh()
      }}>
      <CircleUserRound size={17} /><span>{paused ? '暂停' : account ? '账号' : '登录'}</span>
    </button>, anchor)}
    {notice && <div className="toast" role="status">{notice}</div>}
    {sync && account && token && panel?.token === token && (panel.kind === 'copies'
      ? <ImportedDrafts key={token} issue={issue} sync={sync} guard={guard} close={() => setPanel(null)} />
      : panel.kind === 'receipt' ? sync.imports.last && <Dialog title="上次导入结果" className="import-dialog" close={() => setPanel(null)}>
        <div className="import-body">
          <ImportReceipt {...sync.imports.last} importOnly={stage === 'import'} />
          <p className="import-footnote">本页仅保留最近一次导入结果，刷新或退出登录后清除。</p>
        </div>
        <div className="import-footer"><button className="primary" onClick={() => setPanel(null)}>完成</button></div>
      </Dialog>
      : <GuestImport key={token} automatic={panel.kind === 'auto'} importOnly={stage === 'import'} email={account} csrf={token}
        sync={sync} issue={issue} guard={guard} close={() => setPanel(null)} />)}
    {open && <dialog className="account-dialog" ref={dialog} aria-labelledby="account-title"
      onCancel={event => { event.preventDefault(); cancel() }}
      onClick={event => { if (event.target === event.currentTarget) cancel() }}>
      <div className="account-content">
        <div className="account-header">
          <img src="/shicai.svg" alt="" width="32" height="32" />
          <h2 id="account-title" tabIndex={-1} data-initial={step.kind === 'create' || undefined}>
            {paused ? '账号已暂停' : account ? '我的账号' : titles[step.kind]}
          </h2>
          <button type="button" className="icon-button" onClick={cancel} aria-label="关闭"><X size={20} /></button>
        </div>
        {offline ? <>
          <p role="alert">暂时无法核实登录状态，请重试。本机记录不受影响。</p>
          <button type="button" className="secondary" data-initial onClick={() => void refresh()}>重试</button>
        </> : !session ? <p role="status">正在核实登录状态…</p> : paused ? <>
          <p><HardDrive size={16} />仅显示本机记录。</p>
          <p>恢复写入时，若原登录仍有效，本页会继续同步。共用设备请退出登录。</p>
          {error && <p role="alert">{error}</p>}
          <div className="account-actions">
            <button className="secondary" disabled={!!busy} onClick={() => void perform('logout')}>
              <LogOut size={16} />退出登录
            </button>
            <button className="primary" disabled={!!busy} data-initial onClick={() => void refresh()}>重新检查</button>
          </div>
        </> : account ? <>
          <div className="account-address"><Mail size={18} />{account}</div>
          <p><HardDrive size={16} />{session.stage === 'write'
            ? '在账号模式下，选号、草稿、收藏和标记可跨设备同步。登录不会自动上传本机记录。'
            : stageNotes[session.stage]}</p>
          <p><ShieldCheck size={16} />AI 长期记忆未开启。</p>
          {stage !== 'write' && hasPendingSync() && <p className="account-trial" role="status">
            账号尚有修改待同步。请保留此标签页，恢复写入后会继续同步。
          </p>}
          {sync && <div className="import-links">
            <button disabled={!!busy} onClick={() => show('manual')}><FileInput size={16} />导入本机记录</button>
            {stage === 'write' && <button disabled={!!busy} onClick={() => show('copies')}><NotebookPen size={16} />导入的草稿</button>}
            {sync?.imports.last && <button disabled={!!busy} onClick={() => show('receipt')}><ListChecks size={16} />上次导入结果</button>}
          </div>}
          <p className="account-switch-note">{withRetry
            ? '上次导入结果待确认。点「导入本机记录」可重试，退出或切换账号将清除重试信息。'
            : '切换账号会先退出当前账号。'}</p>
          {error && <p role="alert">{error}</p>}
          <div className="account-actions">
            <button type="button" className="secondary" disabled={!!busy} onClick={() => void perform('logout')}>
              <LogOut size={16} />退出登录
            </button>
            <button type="button" className="primary" disabled={!!busy} onClick={() => void perform('switch')}>切换账号</button>
          </div>
        </> : <form noValidate onSubmit={event => { event.preventDefault(); void perform(action) }}>
          {step.kind === 'email' ? <>
            <p>用邮箱验证码登录。首次验证后，你可以选择是否创建账号。</p>
            <label htmlFor="account-email">邮箱</label>
            <input id="account-email" type="email" inputMode="email" autoComplete="off" autoCapitalize="none" aria-describedby="account-trial"
              data-initial spellCheck={false} maxLength={254} placeholder="name@example.com" required value={email}
              readOnly={!!busy} onChange={e => { setEmail(e.target.value); setError('') }} />
          </> : step.kind === 'code' ? <>
            <div className="account-recipient">
              <strong>{email}</strong>
              <button type="button" disabled={!!busy} onClick={() => {
                setStep({ kind: 'email' })
                setCode('')
                setError('')
              }}>修改邮箱</button>
            </div>
            <label htmlFor="account-code">验证码</label>
            <input id="account-code" className="account-code" type="text" inputMode="numeric" autoComplete="one-time-code"
              aria-describedby="account-trial" data-initial={!!step.id || undefined} value={code} placeholder="6 位数字" required readOnly={!!busy || !step.id}
              onChange={e => { setCode(e.target.value.normalize('NFKC').replace(/\D/g, '').slice(0, 6)); setError('') }} />
            <div className="account-timer">
              <span>{expiresIn ? `${Math.floor(expiresIn / 60)}:${String(expiresIn % 60).padStart(2, '0')} 内有效` : '请重新获取验证码'}</span>
              <button type="button" aria-label="重新获取" disabled={!!busy || retryIn > 0} onClick={() => void perform('send')}>
                {retryIn ? `${retryIn} 秒后重新获取` : busy === 'send' ? '正在发送…' : '重新获取'}
              </button>
            </div>
          </> : <>
            <div className="account-address"><ShieldCheck size={18} />{email}</div>
            <p>邮箱已验证。确认后将使用此邮箱创建账号并登录。取消后仍可继续选号。</p>
            <p>账号模式会同步草稿、收藏和标记。本机记录需另行确认才会导入，AI 长期记忆保持关闭。</p>
          </>}
          {step.kind !== 'create' && <p className="account-trial" id="account-trial">
            本机演练仅限测试邮箱，不发送真实邮件。请在模拟收件箱查看验证码，文件位置见启动终端。
          </p>}
          {error && <p role="alert" tabIndex={-1} data-initial={(step.kind === 'code' && !step.id) || undefined}>{error}</p>}
          <div className="account-actions">
            <button className="secondary" type="button" onClick={cancel}>取消</button>
            <button className="primary" type="submit" aria-busy={!!busy}
              disabled={!!busy || (step.kind === 'email' && retryIn > 0) || (step.kind === 'code' && !step.id)}>
              {busy ? '请稍候…' : step.kind === 'email' ? retryIn ? `${retryIn} 秒后可获取` : '获取验证码'
                : step.kind === 'code' ? '验证并继续' : '确认创建账号'}
            </button>
          </div>
        </form>}
      </div>
    </dialog>}
  </>
}
