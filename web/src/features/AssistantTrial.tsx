import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { AccountError } from '../data/accountRequest'
import { MessageCircle, RefreshCw, Sparkles, Trash2 } from 'lucide-react'
import { compareTickets, interpret, needsChange, prompts, type Command, type Instruction } from '../domain/assistantCommands'
import type { Reference } from '../domain/assistantFollow'
import { assistantContext, conditionSource, editEvidence } from '../domain/assistantContext'
import { groupNumbers } from '../domain/planIdentity'
import { usePlanReview, type ReadPlans } from './PlanReview'
import { useBatchVersions, type Revise } from './useBatchVersions'
import { useReplyView } from './useReplyView'
import type { ChartSpotlight } from '../domain/chartSpotlight'
import { questionHistory } from '../domain/assistantQuestion'
import { enoughCombinations, insufficient } from '../domain/assistantBatch'
import { localSolveOnly, solveSampleText } from '../domain/solveIntent'
import { liveQuestionRows } from '../domain/liveAnalysis'
import { historyContext } from '../domain/historyContext'
import { assistantEntry, localHelp } from '../domain/assistantEntry'
import { complete, digits } from '../domain/chart'
import type { Draw } from '../domain/draw'
import type { Draft } from '../domain/picker'
import { onceText, type Intent, type Preference } from '../domain/preferences'
import { useStrategies } from './useStrategies'
import type { PanelProps } from './PreferencePanel'
import type { Ticket } from '../domain/tickets'
import type { TrendQuery } from '../domain/trendQuery'
import { quotaBlock, quotaLabel, readQuota, requestSuggestion, TrialError, type Quota, type Suggest, type TrialContext } from './assistantTrialApi'
import { live, personal, unifiedEntry } from '../trialModes'
import { AssistantChat, type ChatEntry, type Turn } from './AssistantChat'
import { planRows, reviewPlan, type PlanGapNotice } from '../domain/conditionPlan'
import { PlanConsent } from './PlanConsent'
import { requestPlan } from './planApi'
import { SolveConsent } from './SolveConsent'
import { DeepSeekConsent } from './DeepSeekConsent'
import { AgentBudgetDetails } from './AgentBudgetDetails'
import { budgetWarning, modes, yuan, type AgentMode } from './agentBudget'
import { Numbers } from './Numbers'
import './assistantTrial.css'
import './assistantChat.css'
import './candidateRows.css'

export type TrialProps = TrialContext & {
  onSpotlight?: (value: ChartSpotlight | undefined) => void
  returnSignal?: number
  previousCode: string | null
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
  readPlans?: ReadPlans
  revise?: Revise
  suggest: Suggest
}

type PlanApproval = { message: string; version: number; mode: AgentMode; quota: Quota }

type Confirmation = {
  instruction: Instruction
  mode?: AgentMode
  selected?: Reference | null
  focus?: readonly boolean[]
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
  const [notice, setNotice] = useState<string | PlanGapNotice>(session?.notice ??
    (props.changed ? '期次或开奖版本已变化，已清除旧对话和临时候选。' : ''))
  const [open, setOpen] = useState(!!session?.startOpen)
  const [text, setText] = useState('')
  const [management, setManagement] = useState<Intent | null>(null)
  const [turns, setTurns] = useState<ChatEntry[]>([])
  // A new guest page or temporary thread must not inherit a previous signature.
  const [contextId] = useState(() => crypto.randomUUID())
  const [selected, setSelected] = useState<Reference | null>()
  const [recalled, setRecalled] = useState<Turn>()
  const [approval, setApproval] = useState<PlanApproval | null>(null)
  const planning = useRef<AbortController | null>(null)
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null)
  const [mode, setMode] = useState<AgentMode>('smart')
  const [direct, setDirect] = useState<Instruction['action'] | null>(null)
  const [pending, setPending] = useState('')
  const sending = !!pending
  const variant = useRef(session?.variant ?? 0)
  // A revoked temporary preference card disappears, but its number must
  // never be reassigned to a different set in the same conversation.
  const temporarySerial = useRef(0)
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
      return status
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
      planning.current?.abort()
      reader.current = sender.current = planning.current = null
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

  const spending = quota?.spending
  const agentMode = spending ? mode : undefined
  const blocked = quotaBlock(quota, agentMode)
  const deepseek = quota?.provider === 'deepseek'
  // Never persist a paid shortcut or carry it to another conversation.
  // Switching threads remounts this component. A new scope needs fresh approval.
  useLayoutEffect(() => { setDirect(null) }, [
    open, issue, generation, fromIssue, toIssue, management, session?.memoryVersion, authorized, deepseek, paused, agentMode,
  ])
  useLayoutEffect(() => { if (blocked) setDirect(null) }, [blocked])
  function allowDirect(instruction: Instruction) {
    return personal && open && deepseek && !instruction.tool && !instruction.historyRequest && !instruction.solve &&
      !instruction.count && !instruction.follow && !instruction.birthday && !instruction.fromPreference &&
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
  const busy = reading || sending || guarded || paused || !!session?.memoryBusy || strategies.busy
  const disabled = busy || !!blocked
  const canSolve = live && personal && !!session && !!quota?.enabled && (!!spending || !deepseek)
  // Approval is scoped to this operation and this quota read. A refresh, a
  // revoked preference grant or changed draft invalidates the pending dialog.
  useLayoutEffect(() => {
    if (approval && (disabled || !open || selected || approval.quota !== quota || approval.version !== revision.current ||
        approval.mode !== agentMode || approval.message !== text.trim())) {
      setApproval(null)
      setNotice('条件或助手状态已变化，未发送给 AI。')
    }
    if (confirmation && (busy || (blocked && !confirmation.instruction.solve) ||
        confirmation.quota !== quota || confirmation.version !== revision.current ||
        confirmation.mode !== agentMode || confirmation.selected !== selected)) {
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

  const thread = [...session?.archived ?? [], ...messages]
  const { available, implicit, previous } = assistantContext(thread, issue, generation, !!session?.earlier)
  // A reviewed card on an earlier page is available only after an explicit
  // choice. It never joins the sequence of implicit editing targets.
  if (selected && selected === recalled?.reference && selected.issue === issue && selected.generation === generation) {
    available.set(selected, conditionSource(recalled, available))
  }
  const review = usePlanReview({
    enabled: live && personal && !!session, issue, generation, text, selected,
    turns: messages, readPlans: session?.readPlans, notify: setNotice,
    accept(question) {
      setText(current => current.trim() === question ? '' : current)
    },
    select(turn) {
      setRecalled(turn)
      setSelected(turn.reference)
      setDirect(null)
      setNotice('已引用这版号码。可继续追问或指定要改的球。')
    },
  })
  useLayoutEffect(() => {
    if (recalled && selected !== recalled.reference) setRecalled(undefined)
  }, [recalled, selected])
  const changes = useBatchVersions({
    enabled: live && personal && !!session, open, issue, generation, revision, text, draft,
    temporary: !!session?.temporary, turns: messages, readPlans: session?.readPlans, revise: session?.revise,
    blocked: busy || review.busy, hasQuote: !!selected, notify: setNotice,
    start() { review.dismiss(); setDirect(null) },
    accept(turn, question) {
      if (question) setText(current => current === question ? '' : current)
      setSelected(undefined)
      setTurns(items => [...items, turn])
      setNotice('已生成第 ' + turn.plan!.revision + ' 版。走势图和号码单未变。')
    },
  })
  const recent = turns.at(-1) ?? session?.archived.at(-1)
  const previousHistory = useMemo(() => recent && 'historyResult' in recent && recent.historyResult
    ? historyContext(recent, { issue, generation }, props.allHistory) ?? null : undefined,
  [recent, issue, generation, props.allHistory])
  const view = useReplyView(props, {
    text, thread, recent, selected, open, setOpen, enabled: live && personal, notify: setNotice,
    busy: sending || strategies.busy || review.busy || changes.busy,
    reset(typed) {
      changes.dismiss()
      review.dismiss()
      setDirect(null)
      if (typed) setText('')
      setManagement(null)
    },
  })
  const canPlan = canSolve && !!props.csrf && deepseek && !!agentMode
  const entry = assistantEntry({
    text, line: view.line, view: view.preview, change: changes.query, recall: review.query, planner: canPlan, blocked,
  }, {
    solver: canSolve ? { previousCode: props.previousCode } : undefined,
    tools: spending ? {
      previousCode: props.previousCode,
      history: previousHistory,
      explained: recent && 'instruction' in recent && recent.toolResult?.task === 'explain_ticket'
        ? recent.instruction.follow?.reference : undefined,
    } : undefined,
    live, deepseek, draft, history, all: props.allHistory, saved, previous, implicit, selected, available,
    recent: recent && {
      local: 'local' in recent ? recent.local : undefined,
      periods: 'periods' in recent ? recent.periods : undefined,
      reference: 'reference' in recent && recent.reference && available.has(recent.reference)
        ? recent.reference : undefined,
    },
  }, unifiedEntry && !!session)
  const { route } = entry
  const intent = route.kind === 'preference' ? route.value : undefined
  const preview = entry.action === 'route' && route.kind === 'instruction' && typeof route.value === 'object' ? route.value : undefined
  const localQuery = entry.action === 'route' && (route.kind === 'lookup' || route.kind === 'comparison' || route.kind === 'ranking')
  const localCommand = !review.busy && !changes.busy && !sending && !strategies.busy && ((!paused && entry.action === 'view') ||
    entry.action === 'recall' || (!busy && (!!preview?.solve || entry.action === 'change' || entry.action === 'notice')) ||
    (!strategies.disabled && route.kind === 'strategy') ||
    (!paused && localQuery) || (!!session?.preferences && !!intent && !['once', 'apply'].includes(intent.kind)))
  const quote = deepseek && route.kind !== 'strategy' && (preview?.follow?.reference || selected)

  function openPlanner() {
    if (!canPlan || disabled || approval || confirmation || sender.current || review.busy || changes.busy || !agentMode || !quota) return
    const message = text.trim()
    setDirect(null)
    if (entry.plannerProblem) return setNotice(entry.plannerProblem)
    review.dismiss()
    changes.dismiss()
    view.clear()
    setNotice('')
    setApproval({ message, mode: agentMode, version: revision.current, quota })
  }

  async function interpretPlan(repair: boolean) {
    if (!approval || !props.csrf || !canPlan || disabled || reader.current || sender.current ||
        entry.plannerProblem || approval.message !== text.trim() || !open ||
        approval.quota !== quota || approval.version !== revision.current || approval.mode !== agentMode) return
    const { message, version, mode } = approval
    setApproval(null)
    const controller = new AbortController()
    sender.current = planning.current = controller
    setPending(message)
    let proposal: ReturnType<typeof reviewPlan> | undefined
    try {
      const reply = await requestPlan(props.csrf, message, mode, controller.signal, repair, approval.quota.spending)
      proposal = reviewPlan(message, reply, {
        history, all: props.allHistory, draft, previousCode: props.previousCode,
        includeWorkflow: true, includeReview: true, includeGaps: true, includeFailure: true,
      }, repair)
    } catch (error) {
      proposal = controller.signal.aborted ? '已停止理解条件。已发出的请求可能计费，未生成号码。' :
        error instanceof AccountError ? error.message : '未取得条件，请核对本次费用。'
    } finally {
      if (sender.current === controller) {
        sender.current = null
        channel.current?.postMessage('refresh')
        const status = await refresh()
        setPending('')
        if (planning.current === controller) {
          planning.current = null
          if (controller.signal.aborted) setNotice('已停止理解条件。已发出的请求可能计费，未生成号码。')
          else if (!proposal || !status?.enabled || status.provider !== 'deepseek' || !status.spending || version !== revision.current) {
            setNotice('助手、开奖或试选状态已变化，未生成号码。请核对费用和条件。')
          } else if (typeof proposal === 'string') {
            setNotice(proposal)
          } else if ('gaps' in proposal) {
            setNotice(proposal)
          } else {
            const { rows, instruction, focus } = proposal
            setConfirmation({ quota: status, instruction, focus, mode, selected, version, rows, typed: true, guestHint: '',
              range: rows[0].code + ' – ' + rows.at(-1)!.code,
              verified: rows.filter(row => row.resultState === 'verified').length })
          }
        }
      }
    }
  }

  function localResult(label: string, query: TrendQuery | string, typed = false) {
    if (sending || paused || sender.current || strategies.busy || changes.busy) return
    changes.dismiss()
    review.dismiss()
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
    let line = view.line
    let guestHint = ''
    if (review.busy || changes.busy || sending || sender.current || approval || confirmation) return
    if (!command && entry.action === 'view') return view.show()
    if (!command && entry.action === 'plan') return openPlanner()
    view.clear()
    changes.dismiss()
    if (!command && entry.action === 'change' && changes.query) {
      setDirect(null)
      review.dismiss()
      return changes.open(changes.query)
    }
    if (!command && entry.action === 'recall') {
      if (sending || sender.current || strategies.busy) return
      setDirect(null)
      return void review.find()
    }
    review.dismiss()
    if (!command && entry.action === 'notice') {
      setDirect(null)
      return setNotice(entry.notice)
    }
    if (!command && route.kind === 'ranking') {
      if (sending || paused || sender.current || strategies.busy) return
      const ranking = route.value
      if (typeof ranking === 'string') return setNotice(ranking)
      setTurns(items => [...items, { ...ranking, localRank: true, simulated: null, version: revision.current,
        historySnapshot: { issue, generation },
        instruction: { action: 'suggest', draft, label: text.trim(), numbersOnly: view.numbersOnly } }])
      setNotice('')
      setSelected(undefined)
      setText('')
      return
    }
    if (!command && route.kind === 'strategy') return strategies.submit(route.value, line)
    if (!command && route.kind === 'comparison') {
      const comparison = route.value
      if (sending || paused || sender.current || strategies.busy) return
      if (typeof comparison === 'string') return setNotice(comparison)
      setTurns(items => [...items, { label: line.trim(), periods: comparison }])
      setNotice('')
      setSelected(undefined)
      setText('')
      return
    }
    if (!command && route.kind === 'lookup') return localResult(line.trim(), route.value, true)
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
    const instruction: Instruction | string = command
      ? { action: command, draft, label: prompts[command] }
      : route.kind === 'instruction' ? route.value : interpret(line, draft, deepseek)
    if (typeof instruction === 'string') {
      const help = canPlan && !entry.plannerProblem && typeof route.value === 'string'
      return setNotice(instruction + (help ? ' 新选号也可点「AI 理解条件」核对。' : ''))
    }
    if ('count' in instruction && instruction.count) {
      if (selected) return setNotice('多注选号不引用单注答复，请先取消引用。')
      if (instruction.fromPreference && session?.memoryVersion == null) {
        return setNotice(session?.temporary ? '请先授权本次使用已有偏好。' : '请先开启偏好记忆并保存号码。')
      }
    }
    if ('birthday' in instruction && instruction.birthday) {
      setDirect(null)
      setText(instruction.label)
      setNotice('仅提取月和日作为红球。请核对后再次发送，生日不会上传。')
      return
    }
    void send({ ...instruction, ...(!command && intent && { fromPreference: true }),
      ...(!command && view.numbersOnly && { numbersOnly: true }) }, !command, guestHint)
  }

  async function send(instruction: Instruction, typed = false, guestHint = '', consent?: 'deepseek' | 'local',
    approvedRows?: readonly Draw[]) {
    if (sender.current || paused || review.busy || changes.busy) return
    changes.dismiss()
    review.dismiss()
    const { action, label, follow, tool, historyRequest, solve } = instruction
    const local = !!solve && consent === 'local'
    const version = revision.current
    if (!history.length || history[0].code !== fromIssue || history.at(-1)?.code !== toIssue) {
      return setNotice('走势范围已变化，请重新选择。')
    }
    const asking = action === 'ask'
    // Shortcuts and saved direct-send choices do not carry the composer's
    // wording. Enforce a local-only request here as well as in the parser.
    if (personal && deepseek && action !== 'compare' && (!solve || consent === 'deepseek') &&
        ((live && localSolveOnly(text)) || (asking && (instruction.localOnly || localSolveOnly(label))))) {
      setDirect(null)
      return setNotice(live ? localHelp : '未发送给 DeepSeek。请明确本机选号条件或要查询的期数和指标。')
    }
    if (follow && (!deepseek || !available.has(follow.reference))) {
      return setNotice('引用已失效，请重新选择要追问的回答。')
    }
    const plannedRows = solve?.interpretation && planRows(solve.interpretation.periods, { history, all: props.allHistory })
    const rows = approvedRows ?? plannedRows ?? historyRequest?.rows ?? (!asking && !instruction.count ? history : live
      ? liveQuestionRows(solve ? solveSampleText(label) : label, history, props.allHistory, solve?.sample ?? follow?.reference,
        tool?.task === 'avoid_previous' || !!solve?.previous)
      : questionHistory(label, history, follow?.reference))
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
    if (busy || (blocked && (!solve || consent === 'deepseek')) || reader.current || !quota) return
    if (solve && (!canSolve || (solve.previous && (props.previousCode !== solve.previous.code ||
        props.allHistory.at(-1) !== solve.previous)))) return setNotice('上期或助手模式已变更，请重新核实。')
    if (tool && (!agentMode || (tool.task === 'avoid_previous' &&
        (props.previousCode !== tool.previous.code || props.allHistory.at(-1) !== tool.previous)))) {
      return setNotice('上期或助手模式已变更，请重新提问。')
    }
    if (instruction.count && !enoughCombinations(instruction)) return setNotice(insufficient)
    const error = needsChange(instruction)
    if (error) return setNotice(error)
    if (direct === action && allowDirect(instruction)) consent = 'deepseek'
    if ((deepseek || solve) && !consent) {
      if (tool || historyRequest || solve) setDirect(null)
      setConfirmation({ instruction, typed, guestHint, quota, mode: agentMode, selected, version, range: context.range, rows,
        verified: rows.filter(row => row.resultState === 'verified').length })
      return
    }
    const controller = new AbortController()
    sender.current = controller
    setGuarded(true)
    setPending(label)
    setNotice('')
    const timer = window.setTimeout(() => controller.abort(), agentMode ? modes[agentMode].timeout : deepseek ? 30000 : 15000)
    try {
      const result = await requestSuggestion({ issue, generation, fromIssue: first, toIssue: last, draft: instruction.draft },
        version, action, {
          quota, consent: consent === 'deepseek' ? consent : undefined, agentMode: local ? undefined : agentMode,
          tool, historyRequest, solve, count: instruction.count, question: asking && !local ? label : undefined,
          expectedOutput: instruction.expectedOutput,
          contextId: !local && deepseek && (!session || session.temporary) ? contextId : undefined,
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
      const temporaryGroup = session?.temporary && result.plan?.revision === 1 ? ++temporarySerial.current : undefined
      setTurns(previous => [...previous, { ...context, temporaryGroup, ticket: result.ticket, tickets: result.tickets, answer: result.explanation + guestHint,
        memory: result.note, simulated: result.simulated, reference: result.reference,
        ...(follow?.edit && { conditionEvidence: editEvidence(available.get(follow.reference)) }),
        ...(result.solveResult && { solveResult: result.solveResult }),
        historySnapshot: { issue, generation },
        ...(result.historyResult && { historyResult: result.historyResult }),
        statistics: result.statistics, toolResult: result.toolResult, plan: result.plan }])
    } catch (error) {
      setDirect(null)
      if (sender.current === controller && controller.signal.reason !== 'preference-revoked') {
        setNotice(controller.signal.reason === 'user-stop'
          ? local ? '已停止等待本机结果。这一步未调用 DeepSeek，请查看会话记录。'
            : '已停止等待。已发送的请求可能计费，请核实预算和会话记录，避免重复发送。'
          : error instanceof TrialError || error instanceof AccountError
          ? error.message : spending ? '本次结果待核实，请先查看预算详情。' : '本次结果待核实，请先查看剩余次数。')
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

  const hint = reading ? live ? '正在核实额度…' : personal ? '正在核实可用次数…' : '正在核实试用次数…' : sending ? '正在核实本次请求…'
    : blocked ? blocked + '，仍可手选、随机补齐、存图和查看本机统计。'
    : filled ? '已选齐六红一蓝。可加入号码单，或打开助手另选一组。'
    : personal ? '补齐时保留已选号码，避开排除球。' : '保留已选号码，避开排除球。成功补齐计 1 次。'

  const remaining = quota ? quotaLabel(quota) : reading ? '核实中…' : live ? '额度待核实' : '次数待核实'
  const stop = () => (sender.current ?? planning.current)?.abort('user-stop')
  const status = <>{notice && <strong>{typeof notice === 'string' ? notice : notice.summary} </strong>}
    {spending ? budgetWarning(spending) : !!quota?.pending && '有 ' + quota.pending + ' 次待核实。'}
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
      {deepseek && <strong>{spending ? 'DeepSeek 本月余 ' + yuan(spending.month_remaining) + '。' :
        personal ? 'DeepSeek 按次收费，不限每日次数。' : 'DeepSeek 试用，每次发送前需确认费用与范围。'}</strong>}
      {session && (session.temporary ? authorized ? '临时对话不存档，偏好仅本次只读。' : '临时对话不存档。' :
        personal ? '普通对话保存在这台电脑上。' : '普通对话会保存至试用账号。')}{status}
    </p>
    <div className="assistant-actions">
      {spending && sending ? <button className="assistant-send" type="button" onClick={stop}>停止等待</button> :
      <button className="assistant-send" type="button" disabled={disabled || filled} aria-busy={sending}
        onClick={event => { if (event.detail <= 1) submit('complete') }}>
        {deepseek ? 'DeepSeek 补齐' : quota ? '模拟补齐' : '补齐号码'}
      </button>}
      <button className="assistant-open" type="button" aria-haspopup="dialog"
        onClick={() => setOpen(true)}><MessageCircle size={16} />选号助手</button>
    </div>
    {active && <div className="assistant-current">
      <span>正在编辑{props.rowLabel}，保存只会加入这一注。</span>
      <button type="button" onClick={props.onRemove} disabled={paused}><Trash2 size={14} />移除候选</button>
    </div>}
    {last?.ticket && <div className="assistant-result" aria-live="polite">
      <span>第 {issue} 期 · {last.solveResult ? '条件选号' : last.localRank ? '本机按频次取号' : last.simulated ? '上次模拟' : 'DeepSeek 建议'}</span>
      <span role="img" aria-label={'红球 ' + last.ticket.reds.map(digits).join('、') + '，蓝球 ' + digits(last.ticket.blue)}>
        <Numbers pick={last.ticket} />
      </span>
      <button type="button" disabled={paused} onClick={() => place(last)}>放到图上</button>
    </div>}
    {last?.tickets && <div className="assistant-result" aria-live="polite">
      <span>{last.plan && last.plan.revision > 1 ? '第 ' + last.plan.revision + ' 版' :
        last.solveResult ? '条件选号' : last.simulated ? '上次模拟' : 'DeepSeek'} · {last.tickets.length} 注候选</span>
      <button type="button" onClick={() => setOpen(true)}>查看整组号码</button>
    </div>}
    {open && <AssistantChat turns={turns} pending={pending} disabled={disabled || review.busy || changes.busy}
      view={view}
      groups={session?.earlier ? undefined : groupNumbers(thread)}
      planReview={changes.card || review.card} entryPreview={'preview' in entry ? entry.preview : undefined}
      solvePreview={preview?.solve?.spec.count} canSolve={canSolve}
      onChangePlan={live && personal && session ? changes.action : undefined}
      changeBusy={busy || review.busy || changes.busy}
      onPlan={canPlan ? openPlanner : undefined} planning={!!planning.current && sending}
      agent={spending && <AgentBudgetDetails spending={spending} mode={mode} busy={sending} stop={stop}
        change={value => { setMode(value); setNotice('') }} />}
      direct={direct && <div className="chat-direct">
        <span>「{prompts[direct]}」直接发送 · {spending ? '每次预留 ' + yuan(modes[mode].reserve) : '按次计费'}</span>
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
      generation={generation} archived={session?.archived} navigation={session?.navigation(sending || strategies.busy || changes.busy)}
      strategies={strategies} strategyPreview={route.kind === 'strategy'}
      batchPreview={preview?.count}
      historyPreview={!!preview?.historyRequest}
      allHistory={props.allHistory} localPreview={localQuery && typeof route.value === 'object'}
      onStats={() => localResult('查看当前范围的走势统计', { kind: 'overview', rows: history })}
      onCheck={ticket => localResult('这注号码在历史上出现过吗？', {
        kind: 'overlap', ticket, rows: props.allHistory, source: '所选候选',
      })}
      earlier={session?.earlier} temporary={session?.temporary}
      paused={paused} remaining={remaining} reload={reload} notice={notice} blocked={blocked}
      issue={issue} draft={draft} rowLabel={props.rowLabel} history={history} saved={saved}
      quote={quote || undefined} select={value => { setSelected(value); setNotice('') }}
      text={text} input={value => {
        view.clear()
        changes.dismiss()
        if (!value.trim() && selected === null) setSelected(undefined)
        setText(value)
        setNotice('')
      }}
      onSubmit={submit} onPlace={place} withPreferences={session?.memoryVersion != null}
      onBatch={(count, keep) => void send({ action: keep ? 'complete' : 'suggest', draft, count,
        label: (keep ? '保留本行已选号码，补齐 ' : '另选 ') + count + ' 注' })}
      onClose={() => {
        planning.current?.abort('user-stop')
        planning.current = null
        if (typeof notice !== 'string') setNotice(notice.summary)
        changes.dismiss(); review.dismiss(); strategies.dismiss(); setOpen(false); setManagement(null)
      }}
      again={turn => {
        if (revision.current !== turn.version) return setNotice('试选或范围已变化，请按当前条件发起新请求。')
        void send(turn.instruction.action === 'ask' || turn.instruction.count ? turn.instruction : { ...turn.instruction, label: '按这组规则再生成' })
      }} />}
    {approval && <PlanConsent message={approval.message} mode={approval.mode} localAvailable={!!preview?.solve}
      spending={approval.quota.spending} onCancel={() => {
        setApproval(null)
        if (unifiedEntry) setNotice(localHelp)
      }} onConfirm={repair => { void interpretPlan(repair) }} />}
    {confirmation && (confirmation.instruction.solve ? <SolveConsent instruction={confirmation.instruction} focus={confirmation.focus}
      range={confirmation.range} verified={confirmation.verified} ordinary={!!session && !session.temporary}
      mode={blocked ? undefined : agentMode} onCancel={() => setConfirmation(null)}
      onConfirm={paid => {
        setConfirmation(null)
        void send(confirmation.instruction, confirmation.typed, confirmation.guestHint, paid ? 'deepseek' : 'local', confirmation.rows)
      }} /> : <DeepSeekConsent instruction={confirmation.instruction} range={confirmation.range}
      agentMode={agentMode} spending={spending}
      allowDirect={allowDirect(confirmation.instruction)}
      verified={confirmation.verified} rows={confirmation.rows} ordinary={!!session && !session.temporary}
      withPreferences={session?.memoryVersion != null && ['complete', 'suggest'].includes(confirmation.instruction.action)}
      onCancel={() => setConfirmation(null)}
      onConfirm={remember => {
        if (allowDirect(confirmation.instruction)) setDirect(remember ? confirmation.instruction.action : null)
        setConfirmation(null)
        void send(confirmation.instruction, confirmation.typed, confirmation.guestHint, 'deepseek', confirmation.rows)
      }} />)}
  </section>
}
