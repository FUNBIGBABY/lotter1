import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, Eye, History, RefreshCw, ShieldCheck } from 'lucide-react'
import { loadReplay, ReplayFailure, revealReplay, type ReplayWindow } from '../data/replayApi'
import type { Draw } from '../domain/draw'
import { createHistory, type History as Picks } from '../domain/picker'
import { checkSheet, toTicket } from '../domain/tickets'
import { Numbers } from './Numbers'
import { SelectionBar } from './SelectionBar'
import { TrendChart } from './TrendChart'
import { useAnalysis } from './useAnalysis'
import { usePicker } from './usePicker'
import './replay.css'

type Props = { code: string; exit: () => void }

function failure(error: unknown) {
  return error instanceof ReplayFailure ? error : new ReplayFailure('读取超时，请稍后重试。')
}

// The reader owns no live dataset, issue clock, saved sheet, analysis or result cache.
export default function Replay({ code, exit }: Props) {
  const [attempt, setAttempt] = useState(0)
  const [data, setData] = useState<ReplayWindow>()
  const [error, setError] = useState<ReplayFailure>()
  const [draft, setDraft] = useState(() => createHistory())

  useEffect(() => {
    const controller = new AbortController()
    const timeout = window.setTimeout(() => controller.abort(), 10000)
    let current = true
    // StrictMode can dispose the effect before its first read.
    queueMicrotask(async () => {
      if (!current) return
      try {
        const value = await loadReplay(code, controller.signal)
        if (current) setData(value)
      } catch (e) {
        if (current) setError(failure(e))
      } finally {
        window.clearTimeout(timeout)
      }
    })
    return () => {
      current = false
      window.clearTimeout(timeout)
      controller.abort()
    }
  }, [code, attempt])

  function reload() {
    setError(undefined)
    setData(undefined)
    setAttempt(n => n + 1)
  }

  return <div className="replay">
    <header className="site-head">
      <div className="shell flex items-center">
        <div className="brand flex items-center"><img src="/shicai.svg" alt="" />拾彩</div>
        <h1><History size={18} />历史回放</h1>
        <button className="ml-auto" onClick={exit}><ArrowLeft size={16} />退出回放</button>
      </div>
    </header>
    <main className="shell">
      {data ? <ReplayBoard data={data} draft={draft} change={setDraft} reload={reload} /> :
        <div className="surface my-6 flex flex-wrap items-center gap-5 p-6">
          {error ? <>
            <p role="alert">{error.message}</p>
            <button className="secondary" onClick={reload}>重新读取</button>
          </> : <p role="status">正在读取目标期之前的开奖…</p>}
        </div>}
    </main>
    <footer><ShieldCheck size={14} />回放仅供复盘，试选和标记只在本页保留</footer>
  </div>
}

type BoardProps = {
  data: ReplayWindow
  draft: Picks
  change: (value: Picks) => void
  reload: () => void
}

function ReplayBoard({ data, draft, change, reload }: BoardProps) {
  const { history, target } = data
  const analysis = useAnalysis(history, { replay: target.code })
  const [message, notify] = useState('')
  const [error, setError] = useState<ReplayFailure>()
  const [result, setResult] = useState<Draw>()
  const [reading, setReading] = useState(false)
  const active = useRef<AbortController | null>(null)
  const summary = useRef<HTMLElement>(null)
  const marking = !!analysis.editor.tool
  const picker = usePicker(draft, change, reading || !!result, marking, notify)
  const ticket = toTicket(picker.draft.pick)
  const hits = ticket && result && checkSheet({ code: target.code, picks: [ticket] }, result)?.[0]

  useEffect(() => {
    if (!result) return
    summary.current?.focus({ preventScroll: true })
    summary.current?.scrollIntoView({ block: 'nearest' })
  }, [result])

  useEffect(() => () => {
    active.current?.abort()
    active.current = null
  }, [])

  async function reveal() {
    if (active.current || result || error?.reload) return
    const controller = new AbortController()
    active.current = controller
    const timeout = window.setTimeout(() => controller.abort(), 10000)
    setReading(true)
    setError(undefined)
    notify('')
    try {
      const draw = await revealReplay(data, controller.signal)
      if (active.current === controller) setResult(draw)
    } catch (e) {
      if (active.current === controller) setError(failure(e))
    } finally {
      window.clearTimeout(timeout)
      if (active.current === controller) {
        active.current = null
        setReading(false)
      }
    }
  }

  const revealButton = error?.reload
    ? <button className="primary" onClick={reload}><RefreshCw size={16} />重新读取</button>
    : <button className="primary" onClick={reveal} disabled={reading}>
      <Eye size={17} />{reading ? '揭晓中…' : '揭晓结果'}
    </button>

  return <>
    <div className="replay-summary">
      <h2>第 {target.code} 期</h2>
      <time dateTime={target.date}>{target.date}</time>
      {data.source === 'sample' && <strong>演示数据</strong>}
      {history.length > 0 && <span>可查至第 {history.at(-1)!.code} 期</span>}
    </div>
    {history.length ? <TrendChart history={history} next={target} analysis={analysis} picker={picker} /> :
      <div className="surface p-6">没有更早的历史数据，可直接揭晓本期结果。</div>}
    {result ? <section className="surface replay-result" data-testid="replay-result" aria-label="揭晓结果"
      role="status" tabIndex={-1} ref={summary}>
      <div>
        <h2>第 {target.code} 期开奖</h2>
        <Numbers pick={result} />
      </div>
      {ticket && hits ? <div className="check-entry">
        <h2>我的试选 <span>命中 {hits.reds.length} 红 {Number(hits.blue)} 蓝</span></h2>
        <Numbers pick={ticket} hits={hits} />
      </div> : <p>{picker.started ? '试选未满一注，未核对。' : '本次未试选。'}</p>}
    </section> : history.length ?
      <SelectionBar code={target.code} title="回放试选" picker={picker} paused={marking || reading}>
        {revealButton}
      </SelectionBar> : <div className="mt-4 flex justify-end">{revealButton}</div>}
    {error && <p className="issue-notice mt-3" role="alert">{error.message}</p>}
    {message && <p className="issue-notice mt-3" role="status">{message}</p>}
  </>
}
