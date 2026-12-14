import { useEffect, useRef, useState } from 'react'
import {
  ChartSpline, CircleHelp, Grid3X3, History, Maximize, Minimize, NotebookPen,
  RefreshCw, ShieldCheck, Tickets, ZoomIn, ZoomOut,
} from 'lucide-react'
import type { DrawDataset, ReadonlyDataset } from './data/draws'
import type { Entry, Favorite } from './domain/book'
import { hasResult } from './domain/draw'
import { createHistory } from './domain/picker'
import { toTicket } from './domain/tickets'
import { BookDialog, BookShelf, type BookView } from './features/BookPanel'
import { TrialFavorites } from './features/TrialFavorites'
import { useBook, type BookControls } from './features/useBook'
import { SelectionBar } from './features/SelectionBar'
import { usePicker } from './features/usePicker'
import { Numbers } from './features/Numbers'
import { HighlightSwitch } from './features/HighlightSwitch'
import { PreviewDialog, type Panel } from './features/PreviewDialog'
import { RangeMenu } from './features/RangeMenu'
import { MarkButton, MarkTools } from './features/MarkTools'
import { useAnalysis } from './features/useAnalysis'
import { TrendGrid } from './features/TrendGrid'
import { AnalysisArchive } from './features/AnalysisArchive'

const beijingTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium', hour12: false,
})

function DrawStatus({ data, refresh }: { data: ReadonlyDataset; refresh?: () => void }) {
  const waiting = data.history.filter(d => d.resultState === 'pending')
  const review = data.history.filter(d => d.resultState === 'review')
  return <div className="draw-status">
    {data.next ? <strong>当前试选 第 {data.next.code} 期</strong> :
      <strong>下期安排待核实，暂停确认。试选和标记不会自动保存。</strong>}
    {waiting.length > 0 && <span>第 {waiting.map(d => d.code).join('、')} 期已截止，等待官方结果</span>}
    {review.length > 0 && <span>第 {review.map(d => d.code).join('、')} 期核验中</span>}
    <span className="draw-source">
      {data.latest && <time dateTime={data.latest.date}>开奖日 {data.latest.date} · </time>}
      版本 {data.generation}
    </span>
    {data.next && data.serverNow && <time dateTime={data.serverNow}>读取时的北京时间 {beijingTime.format(new Date(data.serverNow))}</time>}
    {refresh && <button onClick={refresh}><RefreshCw size={14} />重新读取</button>}
  </div>
}

type AppProps = { data: ReadonlyDataset; retry?: () => void }

export function App({ data, retry }: AppProps) {
  return data.next
    ? <IssueWorkspace data={{ ...data, next: data.next }} />
    : <Workspace data={data} retry={retry} />
}

// Mount the persistent book only for a known issue. A trial must never open another issue's drafts.
function IssueWorkspace({ data }: { data: DrawDataset }) {
  const controls = useBook(data)
  return <Workspace data={data} controls={controls} />
}

function Workspace({ data, controls, retry }: AppProps & { controls?: BookControls }) {
  const { history, next, latest } = data
  const analysis = useAnalysis(history, next?.code ?? null)
  const { range, connected, changeRange, changeView, editor } = analysis
  const [link, setLink] = useState(true)
  const [zoom, setZoom] = useState(false)
  const [focus, setFocus] = useState(false)
  const [panel, setPanel] = useState<Panel | BookView | 'archive' | 'trialFavorites' | null>(null)
  const [trial, setTrial] = useState(() => createHistory())
  const saved = controls?.book.picks ?? []
  const [message, setMessage] = useState('')
  const timer = useRef<number | undefined>(undefined)
  const changeDraft = controls?.change ?? setTrial
  const picker = usePicker(controls?.history ?? trial, changeDraft,
    controls?.blocked ?? false, !!panel || !!editor.tool, notify)

  useEffect(() => () => window.clearTimeout(timer.current), [])
  useEffect(() => {
    const leave = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !panel && !editor.tool) setFocus(false)
    }
    window.addEventListener('keydown', leave)
    return () => window.removeEventListener('keydown', leave)
  }, [panel, editor.tool])

  function notify(text: string) {
    window.clearTimeout(timer.current)
    setMessage(text)
    if (text) timer.current = window.setTimeout(() => setMessage(''), 2600)
  }

  async function addTicket() {
    if (!controls) return
    const error = await controls.confirm()
    if (error) return notify(error)
    picker.changeMode('pick')
    notify('已加入本期号码单')
  }

  function review(item: Entry | Favorite) {
    setPanel(null)
    if (picker.started || picker.hasRules) {
      return notify(controls ? '已有试选或规则，请先清空或加入号码单' : '已有试选或规则，请先清空后再使用')
    }
    if (editor.tool) analysis.dispatch({ type: 'tool', tool: null })
    picker.changeMode('pick')
    changeDraft(createHistory(item, 'origin' in item ? item.origin : 'manual'))
    requestAnimationFrame(() => document.querySelector('.picker')?.scrollIntoView({ block: 'center', inline: 'nearest' }))
  }

  function refresh() {
    if ((picker.started || picker.hasRules || editor.marks.length || editor.start) &&
      !window.confirm('重新读取会清除本页的临时试选和标记。继续吗？')) return
    retry?.()
  }

  const bookProps = controls && next ? { controls, show: setPanel, review, next } : null
  const close = () => setPanel(null)
  return (
    <div className={'app' + (focus ? ' focused' : '')}>
      <header className="site-head">
        <div className="shell flex items-center">
          <div className="brand flex items-center"><img src="/shicai.svg" alt="" />拾彩</div>
          <nav className="flex items-stretch" aria-label="主导航">
            <a href="#chart" aria-current="page" aria-label="走势选号"><ChartSpline /><span>走势<span className="nav-extra">选号</span></span></a>
            <button onClick={() => setPanel('history')} aria-label="开奖历史"><History /><span>开奖<span className="nav-extra">历史</span></span></button>
            <button onClick={() => setPanel('archive')} aria-label="分析记录" disabled={analysis.status === 'saving' || analysis.status === 'loading'}>
              <NotebookPen />分析记录
            </button>
            {bookProps ? <button onClick={() => setPanel({ page: 'tickets' })}><Tickets /><span><span className="nav-prefix">本期</span>号码单</span>
              {saved.length > 0 && <span className="count">{saved.length}</span>}</button> :
              <a href="/" target="_blank" rel="noopener"><Tickets />选号演示</a>}
          </nav>
          <div className="utility ml-auto flex items-center">
            <button className="guide-button" onClick={() => setPanel('guide')} aria-label="使用指南"><CircleHelp size={17} /><span>使用指南</span></button>
            <span className="demo"><i />{data.source === 'snapshot' ? '历史快照' : '演示模式'}</span>
          </div>
        </div>
      </header>

      <main className="shell" id="chart">
        <div className="overview flex items-center justify-between">
          <h1>双色球走势图</h1>
          <div className="latest flex items-center">
            <span className="latest-label">{data.source === 'snapshot' ? '最近收录' : '最新开奖'}</span>
            {latest && hasResult(latest) ? <>
              <button onClick={() => setPanel('history')} title="查看开奖历史">第 {latest.code} 期</button>
              <Numbers pick={latest} />
            </> : <span>暂无已核实的开奖结果</span>}
          </div>
        </div>
        {data.source !== 'offline' && <DrawStatus data={data} refresh={retry && refresh} />}

        <section className="surface chart" aria-label="走势图" data-tool={editor.tool} data-mark-hidden={editor.hidden}>
          <div className="tools flex items-center">
            <div className="seg flex">
              <button aria-pressed={connected} onClick={() => changeView(true)}><ChartSpline size={17} />七线走势</button>
              <button aria-pressed={!connected} onClick={() => changeView(false)}><Grid3X3 size={15} />号码分布</button>
            </div>
            <RangeMenu draws={history} range={range} onChange={changeRange} />
            <div className="options ml-auto flex items-center">
              <HighlightSwitch value={link} onChange={() => setLink(!link)} />
              <span className="divider" />
              <MarkButton analysis={analysis} />
              <button className="zoom-toggle" onClick={() => setZoom(!zoom)}
                title={zoom ? '还原号码' : '放大号码'} aria-label={zoom ? '还原号码' : '放大号码'}>
                {zoom ? <ZoomOut size={17} /> : <ZoomIn size={17} />}<span>{zoom ? '还原号码' : '放大号码'}</span>
              </button>
              <button className="icon-button" onClick={() => setFocus(!focus)}
                title={focus ? '退出专注模式' : '专注模式'} aria-label={focus ? '退出专注模式' : '专注模式'}>
                {focus ? <Minimize size={17} /> : <Maximize size={17} />}
              </button>
            </div>
          </div>
          <MarkTools analysis={analysis} />
          <TrendGrid analysis={analysis} next={next} picker={picker}
            connected={connected} link={link} zoom={zoom} onLink={() => setLink(!link)} />
        </section>

        <SelectionBar picker={picker} paused={!!editor.tool || !!controls?.blocked} code={next?.code ?? null}
          addTicket={addTicket} openFavorites={() => setPanel('trialFavorites')} />
        {bookProps && <BookShelf {...bookProps} />}
      </main>
      <footer><ShieldCheck size={14} />{data.source === 'snapshot' ? '开奖结果以官方公告为准' : '演示数据仅供体验'}，开奖具有随机性，请理性购彩</footer>
      {message && !panel && <div role="status" className="toast">{message}</div>}
      {panel === 'archive' ? <AnalysisArchive data={data} close={close}
        unsaved={analysis.status === 'unavailable' || analysis.status === 'conflict'} /> :
        panel === 'trialFavorites' ? <TrialFavorites current={toTicket(picker.draft.pick)} review={review} close={close} /> :
          typeof panel === 'string' && <PreviewDialog panel={panel} data={data} close={close} />}
      {bookProps && panel && typeof panel !== 'string' && <BookDialog {...bookProps} view={panel} close={close} />}
    </div>
  )
}
