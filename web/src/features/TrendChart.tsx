import { useState } from 'react'
import { ChartSpline, Grid3X3, Maximize, Minimize, ZoomIn, ZoomOut } from 'lucide-react'
import type { Draw } from '../domain/draw'
import { HighlightSwitch } from './HighlightSwitch'
import { MarkButton, MarkTools } from './MarkTools'
import { RangeMenu } from './RangeMenu'
import { TrendGrid, type CandidateRows } from './TrendGrid'
import type { AnalysisControls } from './useAnalysis'
import type { Picker } from './usePicker'

type Props = {
  history: readonly Draw[]
  next: Draw | null
  analysis: AnalysisControls
  picker: Picker
  rows?: CandidateRows
  focus?: boolean
  toggleFocus?: () => void
}

export function TrendChart({ history, next, analysis, picker, rows, focus, toggleFocus }: Props) {
  const { range, connected, changeRange, changeView, editor } = analysis
  const [link, setLink] = useState(true)
  const [zoom, setZoom] = useState(false)

  return (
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
          {!(analysis.replay && picker.blocked) && <MarkButton analysis={analysis} />}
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
      <MarkTools analysis={analysis} />
      <TrendGrid analysis={analysis} next={next} picker={picker} rows={rows}
        connected={connected} link={link} zoom={zoom} onLink={() => setLink(!link)} />
    </section>
  )
}
