import { useEffect, useRef, useState } from 'react'
import {
  ChartSpline, CircleHelp, Grid3X3, History, Maximize, Minimize,
  ShieldCheck, Tickets, ZoomIn, ZoomOut,
} from 'lucide-react'
import type { DrawDataset } from './data/draws'
import type { Entry, Favorite } from './domain/book'
import { hasResult } from './domain/draw'
import { createHistory } from './domain/picker'
import { BookDialog, BookShelf, type BookView } from './features/BookPanel'
import { useBook } from './features/useBook'
import { SelectionBar } from './features/SelectionBar'
import { usePicker } from './features/usePicker'
import { Numbers } from './features/Numbers'
import { HighlightSwitch } from './features/HighlightSwitch'
import { PreviewDialog, type Panel } from './features/PreviewDialog'
import { RangeMenu } from './features/RangeMenu'
import { MarkButton, MarkTools } from './features/MarkTools'
import { useAnalysis } from './features/useAnalysis'
import { TrendGrid } from './features/TrendGrid'

const beijingTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium', hour12: false,
})

function DrawStatus({ data }: { data: DrawDataset }) {
  const waiting = data.history.filter(d => d.resultState === 'pending')
  const review = data.history.filter(d => d.resultState === 'review')
  return <div className="draw-status">
    <strong>当前试选 第 {data.next.code} 期</strong>
    {waiting.length > 0 && <span>第 {waiting.map(d => d.code).join('、')} 期已截止，等待官方结果</span>}
    {review.length > 0 && <span>第 {review.map(d => d.code).join('、')} 期核验中</span>}
    <span className="draw-source">{data.source === 'sample' ? '样本联调' : '快照联调'} · 版本 {data.generation}</span>
    {data.serverNow && <time dateTime={data.serverNow}>读取时的北京时间 {beijingTime.format(new Date(data.serverNow))}</time>}
  </div>
}

export function App({ data }: { data: DrawDataset }) {
  const { history, next, latest } = data
  const analysis = useAnalysis(history, next.code)
  const { range, connected, changeRange, changeView, editor } = analysis
  const [link, setLink] = useState(true)
  const [zoom, setZoom] = useState(false)
  const [focus, setFocus] = useState(false)
  const [panel, setPanel] = useState<Panel | BookView | null>(null)
  const controls = useBook(next.code)
  const saved = controls.book.picks
  const [message, setMessage] = useState('')
  const timer = useRef<number | undefined>(undefined)
  const picker = usePicker(controls.history, controls.change, controls.blocked, !!panel || !!editor.tool, notify)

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
    const error = await controls.confirm()
    if (error) return notify(error)
    picker.changeMode('pick')
    notify('已加入本期号码单')
  }

  function review(item: Entry | Favorite) {
    setPanel(null)
    if (picker.started || picker.hasRules) {
      return notify('已有试选或规则，请先清空或加入号码单')
    }
    if (editor.tool) analysis.dispatch({ type: 'tool', tool: null })
    picker.changeMode('pick')
    controls.change(createHistory(item, 'origin' in item ? item.origin : 'manual'))
    requestAnimationFrame(() => document.querySelector('.picker')?.scrollIntoView({ block: 'center', inline: 'nearest' }))
  }

  const bookProps = { controls, show: setPanel, review, next }
  const close = () => setPanel(null)
  return (
    <div className={'app' + (focus ? ' focused' : '')}>
      <header className="site-head">
        <div className="shell flex items-center">
          <div className="brand flex items-center"><img src="/shicai.svg" alt="" />拾彩</div>
          <nav className="flex items-stretch" aria-label="主导航">
            <a href="#chart" aria-current="page"><ChartSpline />走势选号</a>
            <button onClick={() => setPanel('history')}><History />开奖历史</button>
            <button onClick={() => setPanel({ page: 'tickets' })}><Tickets /><span><span className="nav-prefix">本期</span>号码单</span>
              {saved.length > 0 && <span className="count">{saved.length}</span>}</button>
          </nav>
          <div className="utility ml-auto flex items-center">
            <button className="guide-button" onClick={() => setPanel('guide')} aria-label="使用指南"><CircleHelp size={17} /><span>使用指南</span></button>
            <span className="demo"><i />演示模式</span>
          </div>
        </div>
      </header>

      <main className="shell" id="chart">
        <div className="overview flex items-center justify-between">
          <h1>双色球走势图</h1>
          <div className="latest flex items-center">
            <span className="latest-label">最新开奖</span>
            {latest && hasResult(latest) ? <>
              <button onClick={() => setPanel('history')} title="查看开奖历史">第 {latest.code} 期</button>
              <Numbers pick={latest} />
            </> : <span>暂无已核实的开奖结果</span>}
          </div>
        </div>
        {data.source !== 'offline' && <DrawStatus data={data} />}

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

        <SelectionBar picker={picker} paused={!!editor.tool || controls.blocked} code={controls.book.code} addTicket={addTicket} />
        <BookShelf {...bookProps} />
      </main>
      <footer><ShieldCheck size={14} />演示数据仅供体验，开奖具有随机性，请理性购彩</footer>
      {message && !panel && <div role="status" className="toast">{message}</div>}
      {typeof panel === 'string' && <PreviewDialog panel={panel} data={data} close={close} />}
      {panel && typeof panel !== 'string' && <BookDialog {...bookProps} view={panel} close={close} />}
    </div>
  )
}
