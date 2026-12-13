import { useEffect, useRef, useState } from 'react'
import {
  ChartSpline, Check, CircleHelp, Dices, Grid3X3, History, Maximize, Minimize,
  Plus, ShieldCheck, Tickets, Trash2, X, ZoomIn, ZoomOut,
} from 'lucide-react'
import { previewHistory, previewNext } from './data/preview'
import { complete, digits, empty, randomFill, toggleBall, type Color, type Selection } from './domain/chart'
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
  const [draft, setDraft] = useState(empty)
  const [saved, setSaved] = useState<Selection[]>([])
  const [message, setMessage] = useState('')
  const timer = useRef<number | undefined>(undefined)
  const filled = complete(draft)
  const started = Boolean(draft.reds.length || draft.blue)
  const totals = '已选 ' + draft.reds.length + ' 个红球，' + Number(!!draft.blue) + ' 个蓝球'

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
    timer.current = window.setTimeout(() => setMessage(''), 2600)
  }
  function pick(color: Color, number: number) {
    const next = toggleBall(draft, color, number)
    if (next === draft) return notify('红球已选满 6 个，请先取消一个再替换')
    setMessage('')
    setDraft(next)
  }
  function addTicket() {
    if (!filled) {
      const missing = [draft.reds.length < 6 && (6 - draft.reds.length) + ' 个红球', !draft.blue && '1 个蓝球']
      return notify('还需选择 ' + missing.filter(Boolean).join('和 '))
    }
    if (saved.some(p => p.blue === draft.blue && p.reds.join() === draft.reds.join())) {
      return notify('这组号码已在本期号码单中')
    }
    setSaved([...saved, draft])
    setDraft(empty)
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
          <TrendGrid analysis={analysis} next={previewNext} draft={draft}
            connected={connected} link={link} zoom={zoom} onPick={pick} onLink={() => setLink(!link)} />
        </section>

        <section className="surface selection" aria-label="当前选号" inert={!!editor.tool}>
          <div className="selection-label">
            <h2>本期选号</h2>
            <span>第 {previewNext.code} 期</span>
          </div>
          <div className="selected-slots" aria-label={totals}>
            {Array.from({ length: 7 }, (_, i) => {
              const isBlue = i === 6
              const n = isBlue ? draft.blue : draft.reds[i]
              const color = isBlue ? 'blue' : 'red'
              return <span className="slot" key={i}>
                {isBlue && <Plus size={16} className="between" />}
                {n ? <button type="button" className={'ball ' + color}
                  aria-label={'取消' + (isBlue ? '蓝球 ' : '红球 ') + digits(n)}
                  onClick={() => pick(color, n)}><span>{digits(n)}</span><X size={16} /></button>
                  : <span className={'ghost ' + color}><Plus size={15} /></span>}
              </span>
            })}
          </div>
          <span className="sr-only" aria-live="polite">{totals}</span>
          <div className="actions flex items-center">
            <button className="clear" aria-label="清空选号" disabled={!started}
              onClick={() => { setDraft(empty); setMessage('') }}><Trash2 size={16} />清空</button>
            <button className="secondary" onClick={() => { setDraft(randomFill(filled ? empty : draft)); setMessage('') }}>
              <Dices size={18} />{filled ? '换一注' : started ? '随机补齐' : '随机一注'}
            </button>
            <button className="primary" onClick={addTicket}>
              {filled ? <Check size={18} /> : <Plus size={18} />}加入号码单
            </button>
          </div>
        </section>
      </main>
      <footer><ShieldCheck size={14} />演示数据仅供体验，开奖具有随机性，请理性购彩</footer>
      {message && <div role="status" className="toast">{message}</div>}
      {panel && <PreviewDialog panel={panel} saved={saved} close={() => setPanel(null)}
        remove={i => setSaved(saved.filter((_, index) => index !== i))}
        review={item => {
          if (started) { setPanel(null); notify('已有试选号码，请先清空或加入号码单'); return }
          setDraft(item); setPanel(null)
        }} />}
    </div>
  )
}
