import { useLayoutEffect, useRef, useState } from 'react'
import { replyStyle } from '../domain/replyStyle'
import { digits } from '../domain/chart'
import { localSpotlight, makeSpotlight, parseSpotlight, type SpotlightQuery } from '../domain/chartSpotlight'
import type { Reference } from '../domain/assistantFollow'
import type { ChatEntry, Turn } from './AssistantChat'
import type { TrialProps } from './AssistantTrial'

export type ReplyTarget = { turn: Turn; compact?: boolean }

export function useReplyView(props: TrialProps, chat: {
  text: string
  thread: Turn[]
  recent?: ChatEntry
  selected?: Reference | null
  open: boolean
  enabled: boolean
  busy: boolean
  setOpen: (value: boolean) => void
  notify: (message: string) => void
  reset: (typed: boolean) => void
}) {
  const { onSpotlight, returnSignal, issue, generation, allHistory } = props
  const { thread, text, open, setOpen, selected, notify } = chat
  const [target, setTarget] = useState<ReplyTarget>()
  const returned = useRef(returnSignal)
  useLayoutEffect(() => {
    if (returned.current === returnSignal) return
    returned.current = returnSignal
    setOpen(true)
  }, [returnSignal, setOpen])
  useLayoutEffect(() => {
    if (open) onSpotlight?.(undefined)
  }, [open, onSpotlight])
  useLayoutEffect(() => () => onSpotlight?.(undefined), [onSpotlight])
  const active = target && thread.includes(target.turn) ? target : undefined
  const enabled = !!onSpotlight && chat.enabled
  const style = enabled ? replyStyle(text) : { text, numbersOnly: false }
  const query = enabled ? parseSpotlight(text) : undefined
  const latest = [...thread].reverse()
  const quoted = selected && thread.find(turn => turn.reference === selected)
  const lastPick = selected === undefined ? latest.find(turn => turn.ticket || turn.tickets) : quoted || undefined
  const only = style.numbersOnly && !style.text
  const local = !!query || (only && (!!chat.recent || selected !== undefined || thread.length > 0))
  const blocked = chat.busy || props.paused
  function highlight(turn: Turn | undefined, input: SpotlightQuery, compact?: boolean, typed = false) {
    if (blocked || !onSpotlight) return
    const recent = typed && selected === undefined ? chat.recent : undefined
    const result = recent && 'local' in recent ? localSpotlight(input, recent.local, allHistory)
      : makeSpotlight(input, turn, allHistory, issue, generation)
    if (typeof result === 'string') return notify(result)
    chat.reset(typed)
    setTarget(turn ? { turn, compact } : undefined)
    const ball = (result.color === 'red' ? '红球 ' : '蓝球 ') + digits(result.number)
    notify(ball + ' 在原样本 ' + result.codes.length + ' 期中开出 ' + result.hits + ' 次。' + result.label + '。')
    setOpen(false)
    onSpotlight(result)
  }
  function show() {
    if (blocked) return
    if (query) {
      if (selected === undefined && chat.recent && !('instruction' in chat.recent)) {
        if ('local' in chat.recent) return highlight(undefined, query, undefined, true)
        return notify('请先单独查询一段走势，或点选号回复中的球查看。')
      }
      const source = selected !== undefined ? quoted || undefined :
        latest.find(turn => turn.ticket || turn.tickets || turn.historyResult ||
          turn.instruction.action === 'analyze' || turn.toolResult?.task === 'explain_ticket')
      return highlight(source, query, undefined, true)
    }
    if (!lastPick?.ticket && !lastPick?.tickets) return notify('没有可显示的号码。请选中一条含号码的答复，或说「给我一注，只给号码」。')
    if (lastPick.archived && (lastPick.archived.issue !== issue || lastPick.archived.generation !== generation)) {
      return notify('这组是原期记录，请查看带期号的完整答复。')
    }
    chat.reset(true)
    setTarget({ turn: lastPick, compact: true })
    notify('')
  }
  return {
    target: active, clear: () => setTarget(undefined), show,
    highlight: enabled && !blocked ? highlight : undefined,
    preview: local ? query ? '图上查看 · 本机免费' : '仅看号码 · 本机免费' : undefined,
    numbersOnly: style.numbersOnly, line: only ? '选一注' : style.text,
  }
}
