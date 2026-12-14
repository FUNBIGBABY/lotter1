import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { MessageCircle, RefreshCw, Sparkles, Trash2 } from 'lucide-react'
import { compareTickets, interpret, needsChange, prompts, type Command, type Instruction } from '../domain/assistantCommands'
import { complete, digits } from '../domain/chart'
import type { Draw } from '../domain/draw'
import type { Draft } from '../domain/picker'
import type { Ticket } from '../domain/tickets'
import { quotaBlock, readQuota, requestSuggestion, TrialError, type Quota, type TrialContext } from './assistantTrialApi'
import { AssistantChat, type Turn } from './AssistantChat'
import { Numbers } from './Numbers'
import './assistantTrial.css'
import './assistantChat.css'
import './candidateRows.css'

type Props = TrialContext & {
  paused: boolean
  history: readonly Draw[]
  saved: readonly Ticket[]
  rowLabel: string
  active: string | null
  changed?: boolean
  onRemove: () => void
  onPlace: (ticket: Ticket, rules: Draft) => string
}

export function AssistantTrial(props: Props) {
  const { issue, generation, fromIssue, toIssue, draft, paused, history, saved, active } = props
  const [quota, setQuota] = useState<Quota | null>(null)
  const [reading, setReading] = useState(true)
  const [guarded, setGuarded] = useState(false)
  const [notice, setNotice] = useState(props.changed ? '期次或开奖版本已变化，已清除旧对话和临时候选。' : '')
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [turns, setTurns] = useState<Turn[]>([])
  const [pending, setPending] = useState('')
  const sending = !!pending
  const variant = useRef(0)
  const reader = useRef<AbortController | null>(null)
  const sender = useRef<AbortController | null>(null)
  const channel = useRef<BroadcastChannel | null>(null)
  const revision = useRef(0)
  useLayoutEffect(() => {
    // Even editing then undoing while a request is in flight invalidates that response.
    revision.current++
  }, [issue, generation, fromIssue, toIssue, draft, paused, active])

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
  const disabled = reading || sending || guarded || paused || !!blocked
  const last = turns.reduce<Turn | undefined>((previous, next) => next.ticket ? next : previous, undefined)
  function place(turn: Turn) {
    if (paused || !turn.ticket) return
    const error = props.onPlace(turn.ticket, turn.instruction.draft)
    setNotice(error)
    if (!error) setOpen(false)
  }

  function submit(command?: Command) {
    const instruction = command ? { action: command, draft, label: prompts[command] } : interpret(text, draft)
    if (typeof instruction === 'string') return setNotice(instruction)
    if ('birthday' in instruction && instruction.birthday) {
      setText(instruction.label)
      setNotice('仅提取月和日作为红球。请核对后再次发送，生日不会上传。')
      return
    }
    void send(instruction, !command)
  }

  async function send(instruction: Instruction, typed = false) {
    if (sender.current || paused) return
    const { action, label } = instruction
    const version = revision.current
    const context = { instruction, version, range: fromIssue + ' – ' + toIssue }
    if (action === 'compare') {
      if (typed) setText('')
      setNotice('')
      setTurns(previous => [...previous, { ...context, answer: compareTickets(saved), ticket: null }])
      return
    }
    if (disabled || reader.current) return
    const error = needsChange(instruction)
    if (error) return setNotice(error)
    const controller = new AbortController()
    sender.current = controller
    setGuarded(true)
    setPending(label)
    setNotice('')
    const timer = window.setTimeout(() => controller.abort(), 15000)
    try {
      const result = await requestSuggestion({ issue, generation, fromIssue, toIssue, draft: instruction.draft },
        version, action, '', variant.current, history, controller.signal)
      if (sender.current !== controller) return
      if (revision.current !== version) {
        setNotice('试选或走势范围已变化，本次结果未展示。')
        return
      }
      if (result.ticket) variant.current = (variant.current + 1) % 100
      if (typed) setText(current => current === text ? '' : current)
      setTurns(previous => [...previous, { ...context, ticket: result.ticket, answer: result.explanation,
        statistics: action === 'analyze' ? result.statistics : undefined }])
    } catch (error) {
      if (sender.current === controller) {
        setNotice(error instanceof TrialError ? error.message : '本次结果待核实，请先查看剩余次数。')
      }
    } finally {
      window.clearTimeout(timer)
      if (sender.current === controller) {
        sender.current = null
        setPending('')
        void refresh()
        channel.current?.postMessage('refresh')
      }
    }
  }

  const hint = reading ? '正在核实试用次数…' : sending ? '正在核实本次请求…'
    : blocked ? blocked + '，仍可手选、随机补齐和存图。'
    : filled ? '已选齐六红一蓝。可加入号码单，或打开助手另选一组。'
    : '保留已选号码，避开排除球。成功补齐计 1 次。'

  const remaining = quota ? '今日剩余 ' + quota.remaining + ' 次' : reading ? '核实中…' : '次数待核实'
  const status = <>{notice && <strong>{notice} </strong>}
    {!!quota?.pending && '有 ' + quota.pending + ' 次待核实。'}
    {hint}</>
  const reload = <button type="button" aria-label="刷新额度" title="刷新额度" disabled={sending || reading}
    aria-busy={reading} onClick={() => { setNotice(''); void refresh() }}><RefreshCw size={15} /></button>

  return <section className="assistant-trial surface" aria-label="助手试用">
    <div className="assistant-summary">
      <h2><Sparkles size={17} aria-hidden />助手试用</h2>
      <span aria-live="polite">{remaining}</span>
      {reload}
    </div>
    <p className="assistant-hint" aria-live="polite">{status}</p>
    <div className="assistant-actions">
      <button className="assistant-send" type="button" disabled={disabled || filled} aria-busy={sending}
        onClick={event => { if (event.detail <= 1) submit('complete') }}>模拟补齐</button>
      <button className="assistant-open" type="button" aria-haspopup="dialog"
        onClick={() => setOpen(true)}><MessageCircle size={16} />选号助手</button>
    </div>
    {active && <div className="assistant-current">
      <span>正在编辑{props.rowLabel}，保存只会加入这一注。</span>
      <button type="button" onClick={props.onRemove} disabled={paused}><Trash2 size={14} />移除候选</button>
    </div>}
    {last?.ticket && <div className="assistant-result" aria-live="polite">
      <span>第 {issue} 期 · 上次模拟</span>
      <span role="img" aria-label={'红球 ' + last.ticket.reds.map(digits).join('、') + '，蓝球 ' + digits(last.ticket.blue)}>
        <Numbers pick={last.ticket} />
      </span>
      <button type="button" disabled={paused} onClick={() => place(last)}>放到图上</button>
    </div>}
    {open && <AssistantChat turns={turns} pending={pending} disabled={disabled}
      paused={paused} remaining={remaining} reload={reload} notice={notice} blocked={blocked}
      issue={issue} draft={draft} rowLabel={props.rowLabel} history={history} saved={saved}
      text={text} input={value => { setText(value); setNotice('') }}
      onSubmit={submit} onPlace={place} onClose={() => setOpen(false)}
      again={turn => {
        if (revision.current !== turn.version) return setNotice('试选或范围已变化，请按当前条件发起新请求。')
        void send({ ...turn.instruction, label: '按这组规则再生成' })
      }} />}
  </section>
}
