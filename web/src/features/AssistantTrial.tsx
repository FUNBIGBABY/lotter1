import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { AccountError } from '../data/accountRequest'
import { MessageCircle, RefreshCw, Sparkles, Trash2 } from 'lucide-react'
import { compareTickets, interpret, needsChange, prompts, type Command, type Instruction } from '../domain/assistantCommands'
import { followQuestion, type Reference } from '../domain/assistantFollow'
import { questionHistory } from '../domain/assistantQuestion'
import { batchInstruction, enoughCombinations, insufficient } from '../domain/assistantBatch'
import { asksForInterpretation, continueLocal, continuesAnalysis, liveQuestionRows } from '../domain/liveAnalysis'
import { periodComparison } from '../domain/periodComparison'
import { complete, digits } from '../domain/chart'
import type { Draw } from '../domain/draw'
import type { Draft } from '../domain/picker'
import { onceText, preferenceIntent, type Intent, type Preference } from '../domain/preferences'
import { strategyIntent } from '../domain/strategyIntent'
import { useStrategies } from './useStrategies'
import type { PanelProps } from './PreferencePanel'
import { toTicket, type Ticket } from '../domain/tickets'
import { trendQuery, type TrendQuery } from '../domain/trendQuery'
import { quotaBlock, quotaLabel, readQuota, requestSuggestion, TrialError, type Quota, type Suggest, type TrialContext } from './assistantTrialApi'
import { live, personal } from '../trialModes'
import { AssistantChat, type ChatEntry, type Turn } from './AssistantChat'
import { DeepSeekConsent } from './DeepSeekConsent'
import { Numbers } from './Numbers'
import './assistantTrial.css'
import './assistantChat.css'
import './candidateRows.css'

export type TrialProps = TrialContext & {
  csrf?: string
  switchTemporary: (enabled: boolean) => void
  clearReadOnlyRows: () => void
  activeReadOnly: boolean
  paused: boolean
  history: readonly Draw[]
  allHistory: readonly Draw[]
  saved: readonly Ticket[]
  rowLabel: string
  active: string | null
  changed?: boolean
  onRemove: () => void
  onPlace: (ticket: Ticket | Ticket[], rules: Draft, usedTemporaryMemory: boolean) => string
}

export type Session = {
  temporary: boolean
  startOpen: boolean
  notice: string
  archived: Turn[]
  variant: number
  earlier: ReactNode
  navigation: (pending: boolean) => ReactNode
  preferences?: (props: PanelProps) => ReactNode
  viewTemporary?: () => void
  memoryVersion?: number
  memoryBusy: boolean
  memoryUnavailable: boolean
  verifyPreferences?: () => Promise<Preference[] | undefined>
  read: typeof readQuota
  suggest: Suggest
}

type Confirmation = {
  instruction: Instruction
  typed: boolean
  guestHint: string
  quota: Quota
  version: number
  range: string
  verified: number
  rows: readonly Draw[]
}

export function AssistantTrial(props: TrialProps & { conversation?: Session }) {
  const { issue, generation, fromIssue, toIssue, draft, paused, history, saved, active } = props
  const session = props.conversation
  const loadQuota = session?.read ?? readQuota
  const [quota, setQuota] = useState<Quota | null>(null)
  const [reading, setReading] = useState(true)
  const [guarded, setGuarded] = useState(false)
  const [notice, setNotice] = useState(session?.notice ??
    (props.changed ? '期次或开奖版本已变化，已清除旧对话和临时候选。' : ''))
  const [open, setOpen] = useState(!!session?.startOpen)
  const [text, setText] = useState('')
  const [management, setManagement] = useState<Intent | null>(null)
  const [turns, setTurns] = useState<ChatEntry[]>([])
  // A new guest page or temporary thread must not inherit a previous signature.
  const [contextId] = useState(() => crypto.randomUUID())
  const [selected, setSelected] = useState<Reference | null>()
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null)
  const [direct, setDirect] = useState<Instruction['action'] | null>(null)
  const [pending, setPending] = useState('')
  const sending = !!pending
  const variant = useRef(session?.variant ?? 0)
  const reader = useRef<AbortController | null>(null)
  const sender = useRef<AbortController | null>(null)
  const channel = useRef<BroadcastChannel | null>(null)
  const revision = useRef(0)
  const authorized = !!session?.viewTemporary
  useLayoutEffect(() => {
    if (session?.temporary) setNotice('')
    if (session?.temporary && !authorized) {
      // A revoked grant must not survive in quick results, editable rows or the
      // next request's draft. Unrelated temporary turns remain available.
      sender.current?.abort('preference-revoked')
      setTurns(previous => previous.filter(turn => 'strategy' in turn ? !turn.readOnly :
        'local' in turn ? !turn.local.ticket : 'periods' in turn || !turn.memory))
      props.clearReadOnlyRows()
    }
  }, [session?.temporary, authorized, props.clearReadOnlyRows])
  useLayoutEffect(() => {
    // Even editing then undoing while a request is in flight invalidates that response.
    revision.current++
  }, [issue, generation, fromIssue, toIssue, draft, paused, active, session?.memoryVersion, authorized])

  const refresh = useCallback(async () => {
    if (sender.current) return
    reader.current?.abort()
    const controller = new AbortController()
    reader.current = controller
    setReading(true)
    const timer = window.setTimeout(() => controller.abort(), 6000)
    try {
      const status = await loadQuota(controller.signal).catch(() => null)
      if (reader.current !== controller) return
      reader.current = null
      setQuota(status)
      setReading(false)
    } finally {
      window.clearTimeout(timer)
    }
  }, [loadQuota])

  useLayoutEffect(() => {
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
  const deepseek = quota?.provider === 'deepseek'
  // Never persist a paid shortcut or carry it to another conversation.
  // Switching threads remounts this component. A new scope needs fresh approval.
  useLayoutEffect(() => { setDirect(null) }, [
    open, issue, generation, fromIssue, toIssue, management, session?.memoryVersion, authorized, deepseek, paused,
  ])
  useLayoutEffect(() => { if (blocked) setDirect(null) }, [blocked])
  function allowDirect(instruction: Instruction) {
    return personal && open && deepseek && !instruction.count && !instruction.follow && !instruction.birthday && !instruction.fromPreference &&
      session?.memoryVersion == null && !authorized && !session?.memoryUnavailable
  }
  const filled = complete(draft.pick)
  const strategies = useStrategies(props, {
    revision, sending, notify: setNotice,
    accept(result, typed) {
      if (typed) {
        setText(current => current === result.label ? '' : current)
        setSelected(undefined)
      }
      setTurns(items => [...items, result])
    },
    placed: () => setOpen(false),
    remember: items => setManagement({ kind: 'save', items, alreadyApplied: true }),
  })
  const disabled = reading || sending || guarded || paused || !!blocked || !!session?.memoryBusy || strategies.busy
  // Approval is scoped to this operation and this quota read. A refresh, a
  // revoked preference grant or changed draft invalidates the pending dialog.
  useLayoutEffect(() => {
    if (confirmation && (disabled || confirmation.quota !== quota || confirmation.version !== revision.current)) {
      setConfirmation(null)
      setNotice(personal ? '助手状态或选号条件已变化，本次未发送。请重新核实。' : '试用状态或选号条件已变化，本次未发送。请重新核实。')
    }
  })
  const messages = turns.filter((entry): entry is Turn => 'instruction' in entry)
  const last = messages.reduce<Turn | undefined>((previous, next) => next.ticket || next.tickets ? next : previous, undefined)
  function place(turn: Turn, choice: Ticket | Ticket[] | null = turn.ticket) {
    if (paused || !choice) return
    const error = props.onPlace(choice, turn.instruction.draft, !!(session?.temporary && turn.memory))
    setNotice(error)
    if (!error) setOpen(false)
  }

  const batch = live && text.trim() ? batchInstruction(text, draft, deepseek) : undefined
  const strategy = batch === undefined && text.trim() ? strategyIntent(text) : undefined
  const intent = batch === undefined && strategy === undefined ? preferenceIntent(text, deepseek) : null
  const thread = [...session?.archived ?? [], ...messages]
  const eligible = ({ reference }: Turn) =>
    reference?.issue === issue && reference.generation === generation ? [reference] : []
  const available = thread.flatMap(eligible)
  // Never let “上一注” silently refer to a different ticket before a batch.
  const afterBatch = thread.slice(thread.reduce((start, turn, i) => turn.tickets ? i + 1 : start, 0))
  const implicit = afterBatch.flatMap(eligible)
  const previous = afterBatch.reduce<Ticket | null>((ticket, turn) =>
    turn.ticket && (!turn.archived || (turn.archived.issue === issue && turn.archived.generation === generation))
      ? turn.ticket : ticket, null)
  // Local queries remain local, even if a paid shortcut is active. A change of
  // range on the most recent reply must never be parsed as a ball edit.
  const recent = turns.at(-1) ?? session?.archived.at(-1)
  const liveText = live && batch === undefined && strategy === undefined && !intent && !!text.trim()
  const comparison = liveText ? periodComparison(text, props.allHistory,
    selected === undefined && recent && 'periods' in recent ? recent.periods : undefined) : undefined
  const continuing = liveText && selected === undefined && continuesAnalysis(text)
  const localFollow = continuing && recent && 'local' in recent
    ? continueLocal(text, recent.local, props.allHistory) : undefined
  const quoted = continuing && recent && 'instruction' in recent && recent.reference &&
    available.includes(recent.reference) ? recent.reference : undefined
  const interpretText = liveText && deepseek && (selected || quoted || asksForInterpretation(text))
  const lookup = localFollow ?? (batch === undefined && strategy === undefined && comparison === undefined && !interpretText && text.trim() ? trendQuery(text, {
    history, all: props.allHistory, current: toTicket(draft.pick), previous: selected === undefined ? previous : null,
    selected: selected?.candidate, saved,
  }) : undefined)
  const localCommand = !sending && !strategies.busy && ((!strategies.disabled && strategy !== undefined) ||
    (!paused && (lookup !== undefined || comparison !== undefined)) ||
    (!!session?.preferences && !!intent && !['once', 'apply'].includes(intent.kind)))
  // null is an explicit decision to omit context from the current question.
  const follow = deepseek && batch === undefined && !intent && !lookup && comparison === undefined && strategy === undefined && selected !== null
    ? quoted ? { reference: quoted } : continuing && recent
      ? '请点要引用的答复旁的「追问」，或写明新问题和期数。'
      : followQuestion(text.trim(), draft, implicit, selected) : undefined
  const quote = deepseek && strategy === undefined && (typeof follow === 'object' ? follow.reference : selected || undefined)

  function localResult(label: string, query: TrendQuery | string, typed = false) {
    if (sending || paused || sender.current || strategies.busy) return
    if (typeof query === 'string') return setNotice(query)
    setNotice('')
    if (typed) {
      setText('')
      setSelected(undefined)
    }
    setTurns(items => [...items, { label, local: query }])
  }

  function applyMemory(typed = false) {
    if (session?.memoryVersion == null) return setNotice(session?.temporary ? personal ? '暂无可用偏好。' : '账号中暂无偏好。' : '请先开启偏好记忆并保存号码。')
    void send({ action: filled ? 'suggest' : 'complete', draft, label: '按我的偏好' }, typed)
  }

  function submit(command?: Command) {
    let line = text
    let guestHint = ''
    if (!command && batch !== undefined) {
      if (typeof batch === 'string') return setNotice(batch)
      if (selected) return setNotice('多注选号不引用单注答复，请先取消引用。')
      if (batch.fromPreference && session?.memoryVersion == null) {
        return setNotice(session?.temporary ? '请先授权本次使用已有偏好。' : '请先开启偏好记忆并保存号码。')
      }
      return void send(batch, true)
    }
    if (!command && strategy !== undefined) return strategies.submit(strategy, line)
    if (!command && comparison !== undefined) {
      if (sending || paused || sender.current || strategies.busy) return
      if (typeof comparison === 'string') return setNotice(comparison)
      setTurns(items => [...items, { label: line.trim(), periods: comparison }])
      setNotice('')
      setSelected(undefined)
      setText('')
      return
    }
    if (!command && lookup !== undefined) return localResult(line.trim(), lookup, true)
    if (!command && intent) {
      if (intent.kind === 'error') return setNotice(intent.message)
      if (intent.kind === 'once') line = intent.text
      else if (session?.temporary && session.viewTemporary && intent.kind === 'query') {
        setText('')
        setNotice('')
        session.viewTemporary()
        return
      } else if (session?.viewTemporary && intent.kind === 'apply') {
        return applyMemory(true)
      } else if (session?.preferences && !session.temporary) {
        if (intent.kind === 'apply') return applyMemory(true)
        setNotice('')
        setText('')
        setManagement(intent)
        return
      } else if (intent.kind === 'save' || intent.kind === 'ambiguous') {
        line = onceText(intent.items)
        if (session?.temporary) {
          setText(line.replace(/^保留红球 /, '保留 '))
          return setNotice('临时对话不会修改长期偏好。请核对号码后再次发送，仅用于本次选号。')
        }
        guestHint = personal ? '仅用于本次。' : '仅用于本次。登录并开启偏好记忆后，才能长期保存。'
      } else {
        if (session?.viewTemporary) return setNotice('临时对话不会修改长期偏好。请在普通对话管理偏好。')
        return setNotice(session?.temporary ? '临时对话不读写长期偏好。可以开启「本次使用已有偏好」临时只读。' :
          personal ? '请先开启偏好记忆。' : '请先登录并开启偏好记忆。')
      }
    }
    if (!command && !intent && selected && deepseek && !/生日|比较/.test(line)) {
      if (typeof follow === 'string') return setNotice(follow)
      return void send({ action: 'ask', draft, label: line.trim(), follow }, true)
    }
    const instruction: Instruction | string = command
      ? { action: command, draft, label: prompts[command] } : interpret(line, draft, deepseek)
    if (typeof instruction === 'string') return setNotice(instruction)
    if ('birthday' in instruction && instruction.birthday) {
      setDirect(null)
      setText(instruction.label)
      setNotice('仅提取月和日作为红球。请核对后再次发送，生日不会上传。')
      return
    }
    if (!command && !intent && instruction.action === 'ask') {
      if (typeof follow === 'string') return setNotice(follow)
      if (follow) return void send({ action: 'ask', draft, label: line.trim(), follow }, true)
    }
    void send(!command && intent ? { ...instruction, fromPreference: true } : instruction, !command, guestHint)
  }

  async function send(instruction: Instruction, typed = false, guestHint = '', consent?: 'deepseek') {
    if (sender.current || paused) return
    const { action, label, follow } = instruction
    const version = revision.current
    if (!history.length || history[0].code !== fromIssue || history.at(-1)?.code !== toIssue) {
      return setNotice('走势范围已变化，请重新选择。')
    }
    const asking = action === 'ask'
    if (follow && (!deepseek || !available.includes(follow.reference))) {
      return setNotice('引用已失效，请重新选择要追问的回答。')
    }
    const rows = !asking && !instruction.count ? history : live
      ? liveQuestionRows(label, history, props.allHistory, follow?.reference)
      : questionHistory(label, history, follow?.reference)
    if (typeof rows === 'string') return setNotice(rows)
    const first = rows[0].code, last = rows.at(-1)!.code
    const context = { instruction, version, range: first + ' – ' + last,
      ...(live && asking && { bounds: { from: first, to: last } }) }
    if (action === 'compare') {
      if (typed) setText('')
      setNotice('')
      setTurns(previous => [...previous, { ...context, answer: compareTickets(saved), ticket: null, simulated: null }])
      return
    }
    if (disabled || reader.current || !quota) return
    if (instruction.count && !enoughCombinations(instruction)) return setNotice(insufficient)
    const error = needsChange(instruction)
    if (error) return setNotice(error)
    if (direct === action && allowDirect(instruction)) consent = 'deepseek'
    if (deepseek && !consent) {
      setConfirmation({ instruction, typed, guestHint, quota, version, range: context.range, rows,
        verified: rows.filter(row => row.resultState === 'verified').length })
      return
    }
    const controller = new AbortController()
    sender.current = controller
    setGuarded(true)
    setPending(label)
    setNotice('')
    const timer = window.setTimeout(() => controller.abort(), deepseek ? 30000 : 15000)
    try {
      const result = await requestSuggestion({ issue, generation, fromIssue: first, toIssue: last, draft: instruction.draft },
        version, action, {
          quota, consent, count: instruction.count, question: asking ? label : undefined,
          contextId: deepseek && (!session || session.temporary) ? contextId : undefined,
          follow, referenceConsent: follow && consent ? true : undefined,
        },
        variant.current, rows, controller.signal, session?.suggest)
      if (sender.current !== controller || controller.signal.aborted) return
      if (revision.current !== version) {
        setNotice('试选或走势范围已变化，本次结果未展示。')
        return
      }
      if (result.ticket || result.tickets) variant.current = (variant.current + (result.tickets?.length ?? 1)) % 100
      if (typed) {
        setText(current => current === text ? '' : current)
        setSelected(undefined)
      }
      setTurns(previous => [...previous, { ...context, ticket: result.ticket, tickets: result.tickets, answer: result.explanation + guestHint,
        memory: result.note, simulated: result.simulated, reference: result.reference,
        statistics: action === 'analyze' || asking ? result.statistics : undefined }])
    } catch (error) {
      setDirect(null)
      if (sender.current === controller && controller.signal.reason !== 'preference-revoked') {
        setNotice(error instanceof TrialError || error instanceof AccountError
          ? error.message : '本次结果待核实，请先查看剩余次数。')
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

  const hint = reading ? personal ? '正在核实可用次数…' : '正在核实试用次数…' : sending ? '正在核实本次请求…'
    : blocked ? blocked + '，仍可手选、随机补齐、存图和查看本机统计。'
    : filled ? '已选齐六红一蓝。可加入号码单，或打开助手另选一组。'
    : personal ? '补齐时保留已选号码，避开排除球。' : '保留已选号码，避开排除球。成功补齐计 1 次。'

  const remaining = quota ? quotaLabel(quota) : reading ? '核实中…' : '次数待核实'
  const status = <>{notice && <strong>{notice} </strong>}
    {!!quota?.pending && '有 ' + quota.pending + ' 次待核实。'}
    {hint}</>
  const reload = <button type="button" aria-label="刷新额度" title="刷新额度" disabled={sending || reading}
    aria-busy={reading} onClick={() => { setNotice(''); void refresh() }}><RefreshCw size={15} /></button>

  return <section className="assistant-trial surface" aria-label={personal ? '个人选号助手' : '助手试用'}>
    <div className="assistant-summary">
      <h2><Sparkles size={17} aria-hidden />{session?.temporary ? '临时对话' : personal ? '选号助手' : '助手试用'}</h2>
      <span aria-live="polite">{remaining}</span>
      {reload}
    </div>
    <p className="assistant-hint" aria-live="polite">
      {deepseek && <strong>{personal ? 'DeepSeek 按次收费，不限每日次数。' : 'DeepSeek 试用，每次发送前需确认费用与范围。'}</strong>}
      {session && (session.temporary ? authorized ? '临时对话不存档，偏好仅本次只读。' : '临时对话不存档。' :
        personal ? '普通对话保存在这台电脑上。' : '普通对话会保存至试用账号。')}{status}
    </p>
    <div className="assistant-actions">
      <button className="assistant-send" type="button" disabled={disabled || filled} aria-busy={sending}
        onClick={event => { if (event.detail <= 1) submit('complete') }}>
        {deepseek ? 'DeepSeek 补齐' : quota ? '模拟补齐' : '补齐号码'}
      </button>
      <button className="assistant-open" type="button" aria-haspopup="dialog"
        onClick={() => setOpen(true)}><MessageCircle size={16} />选号助手</button>
    </div>
    {active && <div className="assistant-current">
      <span>正在编辑{props.rowLabel}，保存只会加入这一注。</span>
      <button type="button" onClick={props.onRemove} disabled={paused}><Trash2 size={14} />移除候选</button>
    </div>}
    {last?.ticket && <div className="assistant-result" aria-live="polite">
      <span>第 {issue} 期 · {last.simulated ? '上次模拟' : 'DeepSeek 建议'}</span>
      <span role="img" aria-label={'红球 ' + last.ticket.reds.map(digits).join('、') + '，蓝球 ' + digits(last.ticket.blue)}>
        <Numbers pick={last.ticket} />
      </span>
      <button type="button" disabled={paused} onClick={() => place(last)}>放到图上</button>
    </div>}
    {last?.tickets && <div className="assistant-result" aria-live="polite">
      <span>{last.simulated ? '上次模拟' : 'DeepSeek'} · {last.tickets.length} 注候选</span>
      <button type="button" onClick={() => setOpen(true)}>查看整组号码</button>
    </div>}
    {open && <AssistantChat turns={turns} pending={pending} disabled={disabled}
      direct={direct && <div className="chat-direct">
        <span>「{prompts[direct]}」直接发送 · 按次计费</span>
        <button type="button" onClick={() => setDirect(null)}>恢复逐次确认</button>
      </div>}
      mode={deepseek ? 'DeepSeek 试用' : quota ? '本机模拟' : '模式待核实'}
      localCommand={localCommand}
      preferences={session?.preferences?.({
        request: management, show: setManagement, pending: sending, disabled, apply: () => applyMemory(),
        once: value => {
          setManagement(null)
          const rule = interpret(value, draft)
          if (typeof rule === 'string') return setNotice(rule)
          void send({ ...rule, fromPreference: true })
        },
      })}
      generation={generation} archived={session?.archived} navigation={session?.navigation(sending || strategies.busy)}
      strategies={strategies} strategyPreview={strategy !== undefined}
      batchPreview={typeof batch === 'object' ? batch.count : undefined}
      allHistory={props.allHistory} localPreview={typeof lookup === 'object' || typeof comparison === 'object'}
      onStats={() => localResult('查看当前范围的走势统计', { kind: 'overview', rows: history })}
      onCheck={ticket => localResult('这注号码在历史上出现过吗？', {
        kind: 'overlap', ticket, rows: props.allHistory, source: '所选候选',
      })}
      earlier={session?.earlier} temporary={session?.temporary}
      paused={paused} remaining={remaining} reload={reload} notice={notice} blocked={blocked}
      issue={issue} draft={draft} rowLabel={props.rowLabel} history={history} saved={saved}
      quote={quote || undefined} select={value => { setSelected(value); setNotice('') }}
      text={text} input={value => {
        if (!value.trim() && selected === null) setSelected(undefined)
        setText(value)
        setNotice('')
      }}
      onSubmit={submit} onPlace={place} withPreferences={session?.memoryVersion != null}
      onBatch={(count, keep) => void send({ action: keep ? 'complete' : 'suggest', draft, count,
        label: (keep ? '保留本行已选号码，补齐 ' : '另选 ') + count + ' 注' })}
      onClose={() => { strategies.dismiss(); setOpen(false); setManagement(null) }}
      again={turn => {
        if (revision.current !== turn.version) return setNotice('试选或范围已变化，请按当前条件发起新请求。')
        void send(turn.instruction.action === 'ask' || turn.instruction.count ? turn.instruction : { ...turn.instruction, label: '按这组规则再生成' })
      }} />}
    {confirmation && <DeepSeekConsent instruction={confirmation.instruction} range={confirmation.range}
      allowDirect={allowDirect(confirmation.instruction)}
      verified={confirmation.verified} rows={confirmation.rows} ordinary={!!session && !session.temporary}
      withPreferences={session?.memoryVersion != null && ['complete', 'suggest'].includes(confirmation.instruction.action)}
      onCancel={() => setConfirmation(null)}
      onConfirm={remember => {
        if (allowDirect(confirmation.instruction)) setDirect(remember ? confirmation.instruction.action : null)
        setConfirmation(null)
        void send(confirmation.instruction, confirmation.typed, confirmation.guestHint, 'deepseek')
      }} />}
  </section>
}
