import { useMemo, useRef, useState } from 'react'
import { ArrowLeft, ChartSpline, ChevronDown, Circle, Eye, EyeOff, Grid3X3, RotateCcw, ZoomIn, ZoomOut } from 'lucide-react'
import type { Analysis } from '../data/markStore'
import { archiveWindow, revealMark } from '../domain/archive'
import { digits } from '../domain/chart'
import type { Draw } from '../domain/draw'
import { projectMarks, type Mark, type Point } from '../domain/marks'
import { RangeMenu } from './RangeMenu'
import { TrendGrid } from './TrendGrid'

type ViewProps = { record: Analysis; available: readonly Draw[]; example: boolean; account: boolean; back: () => void }

export function AnalysisView({ record, available, example, account, back }: ViewProps) {
  const { rows, range: original, complete } = useMemo(() => archiveWindow(record, available), [record, available])
  const { target, marks } = record
  const [range, setRange] = useState(original)
  const [connected, setConnected] = useState(record.connected)
  const [hidden, setHidden] = useState(false)
  const [zoom, setZoom] = useState(false)
  const [revision, setRevision] = useState(0)
  const [locate, setLocate] = useState<Point | null>(null)
  const details = useRef<HTMLDetailsElement>(null)
  const history = useMemo(() => rows.slice(range.start, range.end + 1), [range, rows])
  const projected = useMemo(() => projectMarks(marks, history, target), [marks, history, target])
  const missing = marks.length - projected.length
  const codes = useMemo(() => new Set(rows.map(draw => draw.code)), [rows])

  function restore() {
    setRange(original)
    setConnected(record.connected)
    setHidden(false)
    setZoom(false)
    setLocate(null)
    setRevision(n => n + 1)
    if (details.current) details.current.open = false
  }

  function endpoint(mark: Mark, point: Point) {
    const isTarget = point.code === target
    const canLocate = rows.length > 0 && (isTarget || codes.has(point.code))
    return <button type="button" className={'archive-point ' + point.color}
      disabled={!canLocate} onClick={() => {
        setRange(revealMark(rows, mark, range))
        setLocate({ ...point })
        setHidden(false)
        if (details.current) details.current.open = false
      }}>
      {isTarget ? '目标期' : point.code}
      <b>{point.color === 'red' ? '红' : '蓝'} {digits(point.n)}</b>
    </button>
  }

  return <section className="archive-view chart" data-testid="analysis-view" aria-label="只读分析">
    <div className="archive-meta">
      <button type="button" className="archive-back" onClick={back}><ArrowLeft size={15} />返回列表</button>
      <span className="archive-readonly">只读</span>
      <span className="archive-context">{import.meta.env.MODE !== 'guest' && example ? '示例不会保存到本机' :
        account ? '标记时的范围 · 当前开奖数据' : record.snapshot ? '标记时的历史数据' : '旧版记录'}
        <span> · {record.startCode} – {record.endCode}</span>
      </span>
      {!!rows.length && <button type="button" className="archive-restore" onClick={restore}>
        <RotateCcw size={14} />恢复原图</button>}
    </div>
    {!record.snapshot && <p className="archive-alert">
      {complete ? '旧版未保存开奖数据，图中使用当前可用的历史记录。' :
        rows.length ? '原范围内部分历史已不可用，仅展示仍能匹配的期次。' :
          '原范围的历史数据已不可用，可在标记清单中查看原始端点。'}
    </p>}
    {!!rows.length && <>
      <div className="tools flex items-center">
        <div className="seg flex">
          <button aria-pressed={connected} onClick={() => setConnected(true)}><ChartSpline size={17} />七线走势</button>
          <button aria-pressed={!connected} onClick={() => setConnected(false)}><Grid3X3 size={15} />号码分布</button>
        </div>
        <RangeMenu draws={rows} range={range} onChange={setRange} />
        <div className="options ml-auto flex items-center">
          <button aria-label={hidden ? '显示标记' : '隐藏标记'} title={hidden ? '显示标记' : '隐藏标记'}
            onClick={() => setHidden(!hidden)}>
            {hidden ? <EyeOff size={17} /> : <Eye size={17} />}<span>{hidden ? '显示标记' : '隐藏标记'}</span>
          </button>
          <button className="zoom-toggle" onClick={() => setZoom(!zoom)}
            title={zoom ? '还原号码' : '放大号码'} aria-label={zoom ? '还原号码' : '放大号码'}>
            {zoom ? <ZoomOut size={17} /> : <ZoomIn size={17} />}<span>{zoom ? '还原号码' : '放大号码'}</span>
          </button>
        </div>
      </div>
      <TrendGrid key={revision} analysis={{ history, target, visible: hidden ? [] : projected }}
        connected={connected} zoom={zoom} locate={locate} />
    </>}
    <details ref={details} className="archive-points" open={!rows.length || undefined}
      onToggle={e => {
        if (e.currentTarget.open) e.currentTarget.scrollIntoView({ block: 'nearest' })
      }}>
      <summary><Circle size={14} />标记清单 · {marks.length}
        <span aria-live="polite">{hidden ? '标记已隐藏' : !rows.length ? '原始端点' :
          missing ? missing + ' 个在范围外' : '点号码定位'}</span><ChevronDown size={15} />
      </summary>
      <ol>{marks.map(mark => <li key={mark.id}>
        <span>{mark.kind === 'line' ? '连线' : '圈号'}</span>
        {endpoint(mark, mark.a)}
        {mark.kind === 'line' && <>—{endpoint(mark, mark.b)}</>}
      </li>)}</ol>
    </details>
  </section>
}
