import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { App } from '../App'
import type { ReadonlyDataset } from '../data/draws'
import { initialClock, watchIssues } from '../data/issueClock'
import { IssueWriteError } from '../data/drawApi'
import { HistoryOnly } from './HistoryOnly'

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
  replay?: (code: string) => void
  trial?: ReturnType<typeof import('../data/rolloverTrial').stage> & { advance: () => void }
}

type Props = {
  initial: ReadonlyDataset
  retry: () => void
  trial?: typeof import('../data/rolloverTrial')
  replay?: (code: string) => void
}

export function LiveDraws({ initial, retry, trial, replay }: Props) {
  const [clock, setClock] = useState(() => initialClock(initial))
  const [data, setData] = useState(initial)
  const [hold, setHold] = useState<Hold>(null)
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

  const refresh = () => { void watcher.current?.refresh() }
  const locked = clock.expired || switching
  const session: IssueSession = {
    locked, readonly: locked || !!clock.error, refresh, report: setHold,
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

  if (replay && !switching) session.replay = code => {
    if (hold === 'saving') return
    if (hold === 'unsaved' && !window.confirm('进入回放会清除本页未保存的试选和标记。继续吗？')) return
    // Cancel even a stalled heartbeat before giving control to the replay reader.
    watcher.current?.stop()
    replay(code)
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

  return data.history.length
    ? <App key={data.next?.code ?? 'trial'} data={data} session={session} retry={!data.next ? retry : undefined} />
    : <HistoryOnly data={data} retry={retry} />
}
