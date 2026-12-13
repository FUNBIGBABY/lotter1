import { useEffect, useRef, useState } from 'react'
import {
  ChartSpline, CircleHelp, Grid3X3, History, Maximize, Minimize,
  ShieldCheck, Tickets, ZoomIn, ZoomOut,
} from 'lucide-react'
import { previewHistory, previewNext } from './data/preview'
import { containsTicket, toTicket, type Sheet } from './domain/tickets'
import { SelectionBar } from './features/SelectionBar'
import { usePicker } from './features/usePicker'
import { Numbers } from './features/Numbers'
import { HighlightSwitch } from './features/HighlightSwitch'
import { PreviewDialog, type Panel } from './features/PreviewDialog'
import { RangeMenu } from './features/RangeMenu'
import { MarkButton, MarkTools } from './features/MarkTools'
import { useAnalysis } from './features/useAnalysis'
import { TrendGrid } from './features/TrendGrid'

const latest = previewHistory.at(-1)!

export function App() {
  const analysis = useAnalysis(previewHistory, previewNext.code)
  const { range, connected, changeRange, changeView, editor } = analysis
  const [link, setLink] = useState(true)
  const [zoom, setZoom] = useState(false)
  const [focus, setFocus] = useState(false)
  const [panel, setPanel] = useState<Panel | null>(null)
  const [sheet, setSheet] = useState<Sheet>({ code: previewNext.code, picks: [] })
  const saved = sheet.picks
  const [message, setMessage] = useState('')
  const timer = useRef<number | undefined>(undefined)
  const picker = usePicker(!!panel || !!editor.tool, notify)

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

  function addTicket() {
    const draft = picker.draft.pick
    const ticket = toTicket(draft)
    if (!ticket) {
      const missing = [draft.reds.length < 6 && (6 - draft.reds.length) + ' 个红球', !draft.blue && '1 个蓝球']
      return notify('还需选择 ' + missing.filter(Boolean).join('和 '))
    }
    if (containsTicket(sheet, previewNext.code, ticket)) {
      return notify('这组号码已在本期号码单中')
    }
    setSheet({ ...sheet, picks: [...saved, ticket] })
    picker.begin()
    notify('已加入本期号码单，刷新页面后清空')
  }

  return (
    <div className={'app' + (focus ? ' focused' : '')}>
      <header className="site-head">
        <div className="shell flex items-center">
          <div className="brand flex items-center"><img src="/shicai.svg" alt="" />拾彩</div>
          <nav className="flex items-stretch" aria-label="主导航">
            <a href="#chart" aria-current="page"><ChartSpline />走势选号</a>
            <button onClick={() => setPanel('history')}><History />开奖历史</button>
            <button onClick={() => setPanel('tickets')}><Tickets /><span><span className="nav-prefix">本期</span>号码单</span>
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
            <button onClick={() => setPanel('history')} title="查看开奖历史">第 {latest.code} 期</button>
            <Numbers pick={latest} />
          </div>
        </div>

        <section className="surface chart" aria-label="走势图" data-tool={editor.tool} data-mark-hidden={editor.hidden}>
          <div className="tools flex items-center">
            <div className="seg flex">
              <button aria-pressed={connected} onClick={() => changeView(true)}><ChartSpline size={17} />七线走势</button>
              <button aria-pressed={!connected} onClick={() => changeView(false)}><Grid3X3 size={15} />号码分布</button>
            </div>
            <RangeMenu draws={previewHistory} range={range} onChange={changeRange} />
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
          <TrendGrid analysis={analysis} next={previewNext} picker={picker}
            connected={connected} link={link} zoom={zoom} onLink={() => setLink(!link)} />
        </section>

        <SelectionBar picker={picker} paused={!!editor.tool} code={sheet.code} addTicket={addTicket} />
      </main>
      <footer><ShieldCheck size={14} />演示数据仅供体验，开奖具有随机性，请理性购彩</footer>
      {message && !panel && <div role="status" className="toast">{message}</div>}
      {panel && <PreviewDialog panel={panel} sheet={sheet} close={() => setPanel(null)}
        remove={i => setSheet({ ...sheet, picks: saved.filter((_, index) => index !== i) })}
        review={item => {
          if (picker.started || picker.hasRules) {
            setPanel(null); notify('已有试选或规则，请先清空或加入号码单'); return
          }
          if (editor.tool) analysis.dispatch({ type: 'tool', tool: null })
          picker.begin(item); setPanel(null)
        }} />}
    </div>
  )
}
