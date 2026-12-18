import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, ChartSpline, Grid3X3, Maximize, Minimize, X, ZoomIn, ZoomOut } from 'lucide-react'
import { digits } from '../domain/chart'
import type { ChartSpotlight } from '../domain/chartSpotlight'
import type { Draw } from '../domain/draw'
import { HighlightSwitch } from './HighlightSwitch'
import { MarkButton, MarkTools } from './MarkTools'
import { RangeMenu } from './RangeMenu'
import { TrendGrid, type CandidateRows } from './TrendGrid'
import type { AnalysisControls } from './useAnalysis'
import type { Picker } from './usePicker'
import './chartSpotlight.css'

type Props = {
  history: readonly Draw[]
  next: Draw | null
  analysis: AnalysisControls
  picker: Picker
  rows?: CandidateRows
  focus?: boolean
  toggleFocus?: () => void
  spotlight?: ChartSpotlight
  onClearSpotlight?: () => void
  onBackToAssistant?: () => void
}

export function TrendChart({ history, next, analysis, picker, rows, focus, toggleFocus,
  spotlight, onClearSpotlight, onBackToAssistant }: Props) {
  const { range, changeRange, editor } = analysis
  const [link, setLink] = useState(true)
  const [normalZoom, setNormalZoom] = useState(false)
  const [previewZoom, setPreviewZoom] = useState<boolean>()
  const [previewView, setPreviewView] = useState<boolean>()
  const banner = useRef<HTMLDivElement>(null)
  // Do not change the saved range or reuse mark coordinates from a different window.
  const preview = useMemo(() => {
    if (!spotlight) return
    const start = history.findIndex(draw => draw.code === spotlight.from)
    const end = history.findIndex(draw => draw.code === spotlight.to)
    if (start < 0 || end < start) return
    return { range: { start, end }, history: history.slice(start, end + 1), spotlight }
  }, [history, spotlight])
  const connected = preview ? previewView ?? analysis.connected : analysis.connected
  const changeView = preview ? setPreviewView : analysis.changeView
  const zoom = preview ? previewZoom ?? normalZoom : normalZoom
  const setZoom = preview ? setPreviewZoom : setNormalZoom

  useLayoutEffect(() => {
    if (spotlight && !preview) onClearSpotlight?.()
  }, [spotlight, preview, onClearSpotlight])

  useLayoutEffect(() => {
    setPreviewView(undefined)
    setPreviewZoom(undefined)
    if (!preview) return
    // Wait for the assistant dialog to release focus before moving to the chart.
    const frame = requestAnimationFrame(() => {
      banner.current?.focus({ preventScroll: true })
      banner.current?.scrollIntoView({ block: 'start', inline: 'nearest' })
    })
    return () => cancelAnimationFrame(frame)
  }, [preview])

  return (
    <section className="surface chart" aria-label="走势图" data-tool={preview ? undefined : editor.tool} data-mark-hidden={editor.hidden}>
      <div className="tools flex items-center">
        <div className="seg flex">
          <button aria-pressed={connected} onClick={() => changeView(true)}><ChartSpline size={17} />七线走势</button>
          <button aria-pressed={!connected} onClick={() => changeView(false)}><Grid3X3 size={15} />号码分布</button>
        </div>
        <RangeMenu draws={history} range={preview?.range ?? range} onChange={value => {
          if (preview) onClearSpotlight?.()
          changeRange(value)
        }} />
        <div className="options ml-auto flex items-center">
          {!preview && <>
            <HighlightSwitch value={link} onChange={() => setLink(!link)} />
            <span className="divider" />
            {!(analysis.replay && picker.blocked) && <MarkButton analysis={analysis} />}
          </>}
          <button className="zoom-toggle" onClick={() => setZoom(!zoom)}
            title={zoom ? '还原号码' : '放大号码'} aria-label={zoom ? '还原号码' : '放大号码'}>
            {zoom ? <ZoomOut size={17} /> : <ZoomIn size={17} />}<span>{zoom ? '还原号码' : '放大号码'}</span>
          </button>
          {toggleFocus && <button className="icon-button" onClick={toggleFocus}
            title={focus ? '退出专注模式' : '专注模式'} aria-label={focus ? '退出专注模式' : '专注模式'}>
            {focus ? <Minimize size={17} /> : <Maximize size={17} />}
          </button>}
        </div>
      </div>
      {preview ? <div className="chart-spotlight" data-testid="chart-spotlight" ref={banner}
        role="group" aria-labelledby="spotlight-detail" tabIndex={-1}>
        <div id="spotlight-detail" role="status">
          <strong className={preview.spotlight.color}>
            {preview.spotlight.color === 'red' ? '红球' : '蓝球'} {digits(preview.spotlight.number)}
          </strong>
          <b>已核实 {preview.spotlight.codes.length} 期 · 开出 {preview.spotlight.hits} 次</b>
          <span>{preview.spotlight.from} – {preview.spotlight.to}</span>
          <span>{preview.spotlight.label}</span>
        </div>
        <div className="spotlight-actions">
          <button type="button" onClick={onBackToAssistant}><ArrowLeft size={15} />返回助手</button>
          <button type="button" onClick={() => {
            banner.current?.closest('.chart')?.querySelector<HTMLElement>('.grid-scroll')?.focus({ preventScroll: true })
            onClearSpotlight?.()
          }}><X size={15} />清除高亮</button>
        </div>
      </div> : <MarkTools analysis={analysis} />}
      {preview ? <TrendGrid analysis={{ history: preview.history, target: analysis.target, visible: [] }}
        connected={connected} zoom={zoom} spotlight={preview.spotlight} /> :
        <TrendGrid analysis={analysis} next={next} picker={picker} rows={rows}
          connected={connected} link={link} zoom={zoom} onLink={() => setLink(!link)} />}
    </section>
  )
}
