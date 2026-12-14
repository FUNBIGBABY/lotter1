import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, Eye, History, RefreshCw, RotateCcw, ShieldCheck } from 'lucide-react'
import { loadReplay, ReplayClosed, ReplayFailure, revealReplay, type ReplayWindow } from '../data/replayApi'
import { readReplay, type ReplaySave } from '../data/replayStore'
import { hasResult } from '../domain/draw'
import { createHistory } from '../domain/picker'
import { checkSheet, toTicket } from '../domain/tickets'
import { Numbers } from './Numbers'
import { ReplayExport } from './ReplayExport'
import { SelectionBar } from './SelectionBar'
import { TrendChart } from './TrendChart'
import { useAnalysis } from './useAnalysis'
import { usePicker } from './usePicker'
import { useReplaySave } from './useReplaySave'
import './replay.css'

type Props = { code: string; exit: () => void }
type Destination = {
  code: string
  expected?: Pick<ReplayWindow, 'source' | 'generation' | 'target'>
}
type Loaded = { data: ReplayWindow; saved: ReplaySave | null | undefined }

function failure(error: unknown) {
  return error instanceof ReplayFailure ? error : new ReplayFailure('读取超时，请稍后重试。')
}

function ReplayHeader({ exit, busy }: { exit: () => void; busy?: boolean }) {
  return <header className="site-head">
    <div className="shell flex items-center">
      <div className="brand flex items-center"><img src="/shicai.svg" alt="" />拾彩</div>
      <h1><History size={18} />历史回放</h1>
      <button className="ml-auto" onClick={exit} disabled={busy}><ArrowLeft size={16} />退出回放</button>
    </div>
  </header>
}

// Only coordinates cross between rounds. Recheck the link against a fresh
// history response before opening the next target's local record.
function verifyDestination(data: ReplayWindow, { expected }: Destination) {
  if (!expected) return
  const { target, history } = data
  if (data.source !== expected.source || data.generation < expected.generation ||
    target.code !== expected.target.code || target.date !== expected.target.date ||
    target.previousCode !== expected.target.previousCode || target.gapBefore !== expected.target.gapBefore ||
    !history.length || !hasResult(history[history.length - 1])) {
    throw new ReplayFailure('相邻期次的记录已变化，请退出回放后重新选期。')
  }
}

export default function Replay({ code, exit }: Props) {
  const [page, setPage] = useState<Destination>({ code })
  const [loaded, setLoaded] = useState<Loaded>()
  const [error, setError] = useState<ReplayFailure>()

  useEffect(() => {
    const controller = new AbortController()
    const timeout = window.setTimeout(() => controller.abort(), 10000)
    let current = true
    // StrictMode can dispose the effect before its first read.
    queueMicrotask(async () => {
      if (!current) return
      try {
        const data = await loadReplay(page.code, controller.signal)
        if (!current) return
        verifyDestination(data, page)
        const saved = await readReplay(data).catch(() => undefined)
        if (current) setLoaded({ data, saved })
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
  }, [page])

  function open(destination: Destination = { ...page }) {
    window.history.replaceState(window.history.state, '', '?replay=' + encodeURIComponent(destination.code))
    window.scrollTo(0, 0)
    setError(undefined)
    setLoaded(undefined)
    setPage(destination)
  }

  return <div className="replay">
    {loaded ? <ReplayBoard key={page.code} {...loaded} exit={exit} open={open} /> : <>
      <ReplayHeader exit={exit} />
      <main className="shell surface my-6 flex flex-wrap items-center gap-5 p-6">
        {error ? <>
          <p role="alert">{error.message}</p>
          {!(error instanceof ReplayClosed) && <button className="secondary" onClick={() => open()}>重新读取</button>}
        </> : <p role="status">正在读取目标期之前的开奖…</p>}
      </main>
    </>}
    <footer><ShieldCheck size={14} />历史回放仅供复盘，试选不会加入正式号码单</footer>
  </div>
}

type BoardProps = Loaded & { exit: () => void; open: (destination?: Destination) => void }

function ReplayBoard({ data, saved, exit, open }: BoardProps) {
  const { history, target, source, generation } = data
  const [draft, change] = useState(() => saved
    ? { ...createHistory(), present: saved.draft } : createHistory())
  const analysis = useAnalysis(history, { replay: target.code }, saved ?? undefined)
  const [message, notify] = useState('')
  const [error, setError] = useState<ReplayFailure>()
  const [outcome, setOutcome] = useState<Awaited<ReturnType<typeof revealReplay>>>()
  const [revealed, setRevealed] = useState(saved?.revealed ?? false)
  const [reading, setReading] = useState(false)
  const active = useRef<AbortController | null>(null)
  const summary = useRef<HTMLElement>(null)
  const marking = !!analysis.editor.tool
  const picker = usePicker(draft, change, reading || revealed, marking, notify)
  const result = outcome?.draw ?? null
  const ticket = toTicket(picker.draft.pick)
  const hits = ticket && result && checkSheet({ code: target.code, picks: [ticket] }, result)?.[0]
  const { marks } = analysis.editor
  const { history: visible, connected } = analysis
  const progress = useMemo(() => ({
    draft: draft.present, marks, connected, revealed,
    startCode: visible[0]?.code ?? null, endCode: visible.at(-1)?.code ?? null,
  }), [draft.present, marks, connected, revealed, visible])
  const { status, canLeave } = useReplaySave(data, saved, progress)
  const saving = status === 'saving'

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
      const answer = await revealReplay(data, controller.signal)
      if (active.current !== controller) return
      setOutcome(answer)
      setRevealed(true)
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

  function restart() {
    if (!window.confirm('重新试选会清空本期回放的号码、规则和标记。继续吗？')) return
    change(createHistory())
    picker.changeMode('pick')
    analysis.dispatch({ type: 'load', marks: [] })
    setRevealed(false)
    setOutcome(undefined)
    if (!closed) setError(undefined)
  }

  const closed = error instanceof ReplayClosed
  const revealButton = closed ? null : error?.reload
    ? <button className="primary" disabled={saving} onClick={() => { if (canLeave()) open() }}>
      <RefreshCw size={16} />重新读取</button>
    : <button className="primary" onClick={reveal} disabled={reading}>
      <Eye size={17} />{reading ? '揭晓中…' : '揭晓结果'}
    </button>
  const resetButton = <button className="secondary" disabled={saving || reading} onClick={restart}>
    <RotateCcw size={16} />重新试选</button>
  const exporter = <ReplayExport target={target} ticket={ticket} result={result} source={source}
    disabled={reading || marking} />

  return <>
    <ReplayHeader busy={saving} exit={() => { if (canLeave()) exit() }} />
    <main className="shell">
      <div className="replay-summary">
        <h2>第 {target.code} 期</h2>
        <time dateTime={target.date}>{target.date}</time>
        {import.meta.env.MODE !== 'guest' && source === 'sample' && <strong>演示数据</strong>}
        {history.length > 0 && <span>可查至第 {history.at(-1)!.code} 期</span>}
      </div>
      {(status === 'unavailable' || status === 'conflict') &&
        <div className="issue-notice" role="alert">
          {status === 'conflict' ? '其他页面更新了本期回放，本页更改未保存。' : '本机存储不可用，本次回放更改仅在本页保留。'}
          <button disabled={reading} onClick={() => { if (canLeave()) open() }}>重新加载</button>
        </div>}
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
        <div className="replay-nav">
          {history.length > 0 && resetButton}
          {outcome?.next ? <button className="primary" disabled={saving} onClick={() => {
            const next = outcome.next
            if (next && canLeave()) open({ code: next.code, expected: { source, generation, target: next } })
          }}>下一期<ArrowRight size={16} /></button> : <span>暂无可连续回放的下一期</span>}
        </div>
      </section> : revealed ?
        <section className="surface replay-previous" aria-label="上次试选">
          <div><h2>上次已揭晓</h2><p>再次揭晓后查看核对结果</p></div>
          {picker.started && <Numbers pick={picker.draft.pick} />}
          <div className="replay-nav">{history.length > 0 && resetButton}{revealButton}</div>
        </section> : history.length ?
          <SelectionBar code={target.code} title="回放试选" picker={picker} paused={marking || reading}>
            {revealButton}
          </SelectionBar> : <div className="mt-4 flex justify-end">{revealButton}</div>}
      {error && <p className="issue-notice mt-3" role="alert">{error.message}</p>}
      {message && <p className="issue-notice mt-3" role="status">{message}</p>}
      <div className="replay-foot">
        <span role="status" data-testid="replay-save">{saving ? '保存中…' : status === 'saved'
          ? '回放已保存到本机' : status === 'ready' ? '回放进度自动保存至本机' : '更改未保存'}</span>
        {(ticket || result) && exporter}
      </div>
    </main>
  </>
}
