import { personal, profileLabel } from '../trialModes'
import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { Eye, Sparkles } from 'lucide-react'
import { describePreferences } from '../domain/preferences'
import { MemoryError, revokeTemporary, temporaryMemory, type TemporaryMemory } from './preferenceApi'
import type { PanelProps } from './PreferencePanel'

function failure(reason: unknown) {
  if (reason instanceof MemoryError) {
    if (reason.code === 'MEMORY_DISABLED') return '请先在普通对话开启长期偏好记忆。'
    if (reason.code === 'MEMORY_VERSION_CONFLICT') return profileLabel + '偏好已更新，请重新开启本次授权。'
    if (reason.code) return reason.message
  }
  return '未能核实授权，已停止使用偏好。请稍后再试。'
}

// The switch belongs to this temporary chat, not to the lifetime of its dialog.
// Neither the grant nor the approval is written to browser storage.
export function useTemporaryMemory(csrf?: string) {
  const [current, setCurrent] = useState<TemporaryMemory>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [details, setDetails] = useState(false)
  const live = useRef<TemporaryMemory | undefined>(undefined)
  const pending = useRef<AbortController | null>(null)
  const expiry = useRef<number | undefined>(undefined)
  const revision = useRef(0)

  const stop = useCallback((message = '') => {
    const previous = live.current
    const id = ++revision.current
    live.current = undefined
    pending.current?.abort()
    pending.current = null
    window.clearTimeout(expiry.current)
    setBusy(false)
    setDetails(false)
    setCurrent(undefined)
    setMessage(message)
    if (csrf && previous) {
      void revokeTemporary(csrf, previous.temporary_grant).catch(() => {
        if (revision.current === id) setMessage('本页已停用偏好。服务端未确认撤销，授权到期后自动失效。')
      })
    }
  }, [csrf])

  useLayoutEffect(() => {
    if (!csrf) return
    const leave = () => stop()
    window.addEventListener('pagehide', leave)
    return () => {
      window.removeEventListener('pagehide', leave)
      stop()
      // A failed cleanup of this chat must not change notices in the next one.
      revision.current++
    }
  }, [csrf, stop])

  async function read(inspect: boolean, show = inspect) {
    const previous = live.current
    if (!csrf || pending.current || inspect !== !!previous) return
    const request = new AbortController()
    pending.current = request
    revision.current++
    const start = Date.now()
    setBusy(true)
    setMessage('')
    setDetails(false)
    try {
      // Finish a pending opt-in after cancellation solely to revoke its new ID.
      // Queries of an existing grant can be aborted immediately.
      const next = await temporaryMemory(csrf, previous, inspect ? request.signal : undefined)
      if (request.signal.aborted) {
        if (!inspect) void revokeTemporary(csrf, next.temporary_grant).catch(() => {})
        return
      }
      if (!inspect) {
        live.current = next
        const remaining = start + next.expires_in * 1000 - Date.now()
        const expire = () => stop('本次授权已到期，使用偏好需重新开启。')
        if (remaining <= 0) return expire()
        expiry.current = window.setTimeout(expire, remaining)
        setCurrent(next)
      }
      setDetails(show)
      return next
    } catch (error) {
      if (!request.signal.aborted) stop(failure(error))
    } finally {
      if (pending.current === request) {
        pending.current = null
        setBusy(false)
      }
    }
  }

  return {
    current, busy, message, details,
    toggle: () => {
      if (pending.current || live.current) stop()
      else void read(false)
    },
    view: () => void read(true),
    verify: () => read(true, false),
    hideDetails: () => setDetails(false),
    reject: (reason: unknown) => stop(failure(reason)),
  }
}

type Props = Pick<PanelProps, 'pending' | 'disabled' | 'apply'> & {
  access: ReturnType<typeof useTemporaryMemory>
}

export function TemporaryPreferences({ access, pending, disabled, apply }: Props) {
  const { current, busy, message, details } = access
  return <div className="temporary-memory">
    <button type="button" role="switch" aria-label="本次使用已有偏好" aria-checked={!!current}
      disabled={!current && pending} onClick={access.toggle}>
      <span>本次使用已有偏好</span>
      <small>{busy ? '取消核实' : current ? '只读 · 最长 30 分钟' : '已关闭'}</small><i />
    </button>
    {current && <div className="temporary-tools">
      <button type="button" onClick={access.view} disabled={busy || pending}>
        <Eye size={14} />查看我的偏好
      </button>
      {!!current.items.length && <button type="button" onClick={apply} disabled={disabled}>
        <Sparkles size={14} />按我的偏好
      </button>}
    </div>}
    {current && details && <p role="status">{describePreferences(current.items) || (personal ? '暂无个人偏好。' : '账号中暂无偏好。')}</p>}
    {message && <p role="status">{message}</p>}
  </div>
}
