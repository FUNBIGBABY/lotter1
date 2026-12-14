import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { RefreshCw, Sparkles } from 'lucide-react'
import { complete, digits } from '../domain/chart'
import type { Ticket } from '../domain/tickets'
import { completionRequest, quotaBlock, readQuota, simulate, TrialError, type Quota, type TrialContext } from './assistantTrialApi'
import { Numbers } from './Numbers'
import './assistantTrial.css'

export function AssistantTrial(props: TrialContext & { paused: boolean }) {
  const { issue, generation, fromIssue, toIssue, draft, paused } = props
  const [quota, setQuota] = useState<Quota | null>(null)
  const [reading, setReading] = useState(true)
  const [sending, setSending] = useState(false)
  const [guarded, setGuarded] = useState(false)
  const [notice, setNotice] = useState('')
  const [last, setLast] = useState<Ticket | null>(null)
  const reader = useRef<AbortController | null>(null)
  const sender = useRef<AbortController | null>(null)
  const channel = useRef<BroadcastChannel | null>(null)
  const revision = useRef(0)
  useLayoutEffect(() => {
    // Even editing then undoing while a request is in flight invalidates that response.
    revision.current++
  }, [issue, generation, fromIssue, toIssue, draft, paused])

  const refresh = useCallback(async () => {
    if (sender.current) return
    reader.current?.abort()
    const controller = new AbortController()
    reader.current = controller
    setReading(true)
    const timer = window.setTimeout(() => controller.abort(), 6000)
    try {
      const status = await readQuota(controller.signal).catch(() => null)
      if (reader.current !== controller) return
      reader.current = null
      setQuota(status)
      setReading(false)
    } finally {
      window.clearTimeout(timer)
    }
  }, [])

  useEffect(() => {
    const visible = () => { if (!document.hidden) void refresh() }
    try {
      channel.current = new BroadcastChannel('shicai-assistant')
      channel.current.onmessage = visible
    } catch { /* Foreground and manual refresh also work without a channel. */ }
    document.addEventListener('visibilitychange', visible)
    window.addEventListener('online', visible)
    const start = window.setTimeout(refresh, 0)
    return () => {
      window.clearTimeout(start)
      document.removeEventListener('visibilitychange', visible)
      window.removeEventListener('online', visible)
      channel.current?.close()
      reader.current?.abort()
      sender.current?.abort()
      reader.current = sender.current = null
    }
  }, [refresh])

  useEffect(() => {
    if (!quota) return
    const delay = Date.parse(quota.resets_at) - Date.now()
    if (delay <= 0 || delay > 86400000) return
    const timer = window.setTimeout(refresh, delay + 100)
    return () => window.clearTimeout(timer)
  }, [quota, refresh])

  // Two quick taps can arrive as separate single clicks after a fast local reply.
  useEffect(() => {
    if (!guarded) return
    const timer = window.setTimeout(() => setGuarded(false), 500)
    return () => window.clearTimeout(timer)
  }, [guarded])

  const blocked = quotaBlock(quota)
  const filled = complete(draft.pick)
  const disabled = reading || sending || guarded || paused || filled || !!blocked
  async function send() {
    if (disabled || reader.current || sender.current) return
    const controller = new AbortController()
    sender.current = controller
    setSending(true)
    setGuarded(true)
    setNotice('')
    const input = completionRequest(props, revision.current)
    const timer = window.setTimeout(() => controller.abort(), 15000)
    try {
      const ticket = await simulate(input, controller.signal)
      if (sender.current !== controller) return
      if (revision.current === input.draft_version) setLast(ticket)
      else setNotice('试选或走势范围已变化，本次结果未展示。')
    } catch (error) {
      if (sender.current === controller) {
        setNotice(error instanceof TrialError ? error.message : '本次结果待核实，请先查看剩余次数。')
      }
    } finally {
      window.clearTimeout(timer)
      if (sender.current === controller) {
        sender.current = null
        setSending(false)
        void refresh()
        channel.current?.postMessage('refresh')
      }
    }
  }

  const hint = reading ? '正在核实试用次数…' : sending ? '正在按当前试选补齐…'
    : blocked ? blocked + '，仍可手选、随机补齐和存图。'
    : filled ? '已选齐六红一蓝，继续补齐前请先取消部分号码。'
    : '保留已选号码，避开排除球。成功补齐计 1 次。'

  return <section className="assistant-trial surface" aria-label="助手试用">
    <div className="assistant-summary">
      <h2><Sparkles size={17} aria-hidden />助手试用</h2>
      <span aria-live="polite">{quota ? '今日剩余 ' + quota.remaining + ' 次' : reading ? '核实中…' : '次数待核实'}</span>
      <button type="button" aria-label="刷新额度" title="刷新额度" disabled={sending || reading}
        aria-busy={reading} onClick={() => { setNotice(''); void refresh() }}><RefreshCw size={15} /></button>
    </div>
    <p className="assistant-hint" aria-live="polite">
      {notice && <strong>{notice} </strong>}
      {!!quota?.pending && '有 ' + quota.pending + ' 次待核实。'}
      {hint}
    </p>
    <button className="assistant-send" type="button" disabled={disabled} aria-busy={sending}
      onClick={event => { if (event.detail <= 1) void send() }}>模拟补齐</button>
    {last && <div className="assistant-result" aria-live="polite">
      <span>第 {issue} 期 · 上次模拟</span>
      <span role="img" aria-label={'红球 ' + last.reds.map(digits).join('、') + '，蓝球 ' + digits(last.blue)}>
        <Numbers pick={last} />
      </span>
      <span>仅供参考，未修改试选</span>
    </div>}
  </section>
}
