import { personal, profileLabel } from '../trialModes'
import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { complete } from '../domain/chart'
import type { Preference } from '../domain/preferences'
import { compareStrategies, placementRules } from '../domain/strategyComparison'
import type { StrategyIntent } from '../domain/strategyIntent'
import { strategyPicks, type StrategyBatch } from '../domain/strategyPicks'
import type { Ticket } from '../domain/tickets'
import type { Session, TrialProps } from './AssistantTrial'
import { StrategyDialog } from './StrategyCard'

export type StrategyTurn = {
  label: string
  strategy: StrategyBatch
  intent: StrategyIntent
  comparison: ReturnType<typeof compareStrategies>
  range: string
  readOnly: boolean
}

type Request = { intent: StrategyIntent; label: string; typed?: boolean; previous?: Ticket[] }
type Options = {
  revision: RefObject<number>
  sending: boolean
  notify: (message: string) => void
  accept: (result: StrategyTurn, typed: boolean) => void
  placed: () => void
  remember: (items: Preference[]) => void
}

export function useStrategies(props: TrialProps & { conversation?: Session }, options: Options) {
  const { draft, history, saved, conversation: session } = props
  const { revision, notify, accept, placed } = options
  const [open, setOpen] = useState(false)
  const [conflict, setConflict] = useState<{ request: Request; items: Preference[]; version: number }>()
  const [problem, setProblem] = useState('')
  const [busy, setBusy] = useState(false)
  const active = useRef(false)
  const variant = useRef(0)
  const disabled = !!(props.paused || options.sending || busy || session?.memoryBusy)

  function dismiss() {
    active.current = false
    setBusy(false)
    setConflict(undefined)
    setProblem('')
    setOpen(false)
  }

  useLayoutEffect(() => () => { active.current = false }, [])
  useLayoutEffect(() => {
    if (conflict && conflict.version !== revision.current) {
      dismiss()
      notify('选号条件或授权已变化，请重新选择策略。')
    }
  })

  async function checked(useMemory: boolean, action: (items: Preference[]) => void) {
    if (active.current || disabled) return
    const version = revision.current
    const fail = open || conflict ? setProblem : notify
    notify('')
    setProblem('')
    if (!useMemory) return action([])
    active.current = true
    setBusy(true)
    try {
      const items = await session?.verifyPreferences?.()
      if (!active.current) return
      if (!items?.length || version !== revision.current) {
        dismiss()
        notify('偏好、授权或选号条件已变化，请重新核实后再试。')
        return
      }
      action(items)
    } catch {
      if (active.current) fail('无法核实偏好，请稍后再试。')
    } finally {
      if (active.current) {
        active.current = false
        setBusy(false)
      }
    }
  }

  function generate(request: Request, confirmed = false) {
    const { intent, label, typed } = request
    const fail = open || conflict ? setProblem : notify
    if (intent.memory !== 'skip' && session?.memoryUnavailable) {
      return fail('无法核实' + profileLabel + '偏好，请刷新偏好或明确选择忽略偏好。')
    }
    if (intent.memory === 'use' && !session?.verifyPreferences) {
      return fail(session?.temporary ? '请先开启「本次使用已有偏好」，并确认' + (personal ? '已有个人偏好。' : '账号中已有偏好。')
        : (personal ? '请先' : '请先登录，') + '开启偏好记忆并保存号码。也可选择忽略偏好。')
    }
    const useMemory = intent.memory !== 'skip' && !!session?.verifyPreferences
    void checked(useMemory, preferences => {
      const keepPick = intent.keepPick ?? !complete(draft.pick)
      const strategy = strategyPicks({
        draft, history, saved, preferences, keepPick, once: intent.once,
        kinds: intent.kinds, variant: variant.current, previous: request.previous,
      })
      if (typeof strategy === 'string') return fail(strategy)
      if (strategy.conflicts.length && !confirmed) {
        setConflict({ request, items: strategy.conflicts, version: revision.current })
        return
      }
      variant.current++
      accept({
        label, strategy, intent: { ...intent, keepPick },
        range: props.fromIssue + ' – ' + props.toIssue,
        comparison: compareStrategies(strategy.picks.map(pick => pick.ticket), saved, history),
        readOnly: !!session?.temporary && (useMemory || props.activeReadOnly),
      }, !!typed)
      dismiss()
    })
  }

  function place(turn: StrategyTurn, ticket: Ticket) {
    const readOnly = turn.readOnly || props.activeReadOnly
    void checked(readOnly, () => {
      const rules = placementRules(ticket, turn.strategy.rules, draft)
      if (!rules) return notify('与当前锁定或排除条件冲突，请调整后再生成。')
      const error = props.onPlace(ticket, rules, readOnly)
      notify(error)
      if (!error) placed()
    })
  }

  return {
    busy, disabled, place, dismiss,
    configure: () => { notify(''); setOpen(true) },
    submit: (intent: StrategyIntent | string, label: string) => typeof intent === 'string'
      ? notify(intent) : generate({ intent, label, typed: true }),
    again: (turn: StrategyTurn) => generate({
      intent: turn.intent, label: '按当前选号条件再来一组', previous: turn.strategy.picks.map(pick => pick.ticket),
    }),
    remember: session && !session.temporary ? options.remember : undefined,
    panel: (open || conflict) && <StrategyDialog
      draft={draft} hasMemory={!!session?.verifyPreferences} temporary={!!session?.temporary}
      problem={problem} busy={busy} disabled={disabled} close={dismiss} conflict={conflict?.items}
      confirm={() => {
        if (conflict && conflict.version === revision.current) generate(conflict.request, true)
      }}
      generate={intent => generate({ intent, label: '按所选策略生成并比较' })} />,
  }
}
