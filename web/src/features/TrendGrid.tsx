import { memo, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { ArrowDownToLine, MousePointerClick, PenLine } from 'lucide-react'
import { buildLines, columns, pickerHeight, type Color, type Selection } from '../domain/chart'
import { hasResult, type Draw } from '../domain/draw'
import { HighlightSwitch } from './HighlightSwitch'

type GridProps = {
  history: readonly Draw[]
  next: Draw
  draft: Selection
  connected: boolean
  link: boolean
  onLink: () => void
  zoom: boolean
  onPick: (color: Color, number: number) => void
}

const jumps = [
  { col: 0, label: '红 01' }, { col: 8, label: '红 09' },
  { col: 16, label: '红 17' }, { col: 24, label: '红 25' },
  { col: 33, label: '蓝 01' }, { col: 41, label: '蓝 09' },
]

const DrawRow = memo(function DrawRow({ draw, highlight }: { draw: Draw; highlight: Set<string> }) {
  const valid = hasResult(draw)
  return (
    <div className="matrix-row history-row" data-testid="draw-row">
      <div className="fixed-col" title={draw.date}>{draw.code}</div>
      {columns.map(({ color, n, id, label }) => {
        const hit = valid && (color === 'red' ? draw.reds.includes(n) : draw.blue === n)
        const linked = highlight.has(id)
        return (
          <div key={id} data-ball={id} className={'cell ' + color}
            data-hit={hit} data-linked={linked} role="img"
            aria-label={(color === 'red' ? '红球' : '蓝球') + label + (hit ? ' 已开出' : '')}>
            <span className="digit">{label}</span>
          </div>
        )
      })}
      {!valid && <span className="pending">待开奖</span>}
    </div>
  )
})

export function TrendGrid({ history, next, draft, connected, link, zoom, onPick, onLink }: GridProps) {
  const outer = useRef<HTMLDivElement>(null)
  const inner = useRef<HTMLDivElement>(null)
  const [overflow, setOverflow] = useState(false)
  const [away, setAway] = useState(false)
  const [jump, setJump] = useState(0)
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null)
  const lines = useMemo(() => connected ? buildLines(history, next, draft) : [], [connected, history, next, draft])
  const chosen = useMemo(() => columns.filter(({ color, n }) =>
    color === 'red' ? draft.reds.includes(n) : draft.blue === n), [draft])
  const highlight = useMemo(() => new Set(link ? chosen.map(c => c.id) : []), [chosen, link])
  const last = history.at(-1)
  const adjacent = last && last.code === next.previousCode && hasResult(last)

  useLayoutEffect(() => {
    const view = outer.current!
    const content = inner.current!
    function measure() {
      setOverflow(view.scrollWidth - view.clientWidth > 1)
      setAway(view.scrollHeight - view.scrollTop - view.clientHeight > 3)
      const size = content.querySelector('.cell')!.getBoundingClientRect().width
      const offset = view.scrollLeft / size
      const right = view.scrollLeft + view.clientWidth >= view.scrollWidth - 2
      setJump(right && offset > 33 ? 41 : jumps.filter(j => j.col <= offset + 0.3).at(-1)?.col ?? 0)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(view)
    observer.observe(content)
    view.addEventListener('scroll', measure, { passive: true })
    measure()
    return () => { observer.disconnect(); view.removeEventListener('scroll', measure) }
  }, [])

  useLayoutEffect(() => {
    const el = outer.current!
    el.scrollTop = el.scrollHeight
  }, [history])

  function jumpTo(col: number) {
    const el = outer.current!
    const size = inner.current!.querySelector('.cell')!.getBoundingClientRect().width
    el.scrollLeft = size * col
  }

  return (
    <>
      {overflow && <div className="jumpbar" aria-label="号码快速定位">
        {jumps.map(j => <button key={j.col} type="button" className={j.col < 33 ? 'red' : 'blue'}
          aria-label={j.col === 33 ? '跳到蓝球' : '跳到' + j.label.replace(' ', '球 ')}
          aria-current={jump === j.col}
          onPointerUp={e => {
            // During momentum scrolling a tap can end without a synthesized click.
            if (e.pointerType === 'touch' && e.isPrimary) jumpTo(j.col)
          }}
          onClick={() => jumpTo(j.col)}>{j.label}</button>)}
      </div>}
      <div className="grid-scroll" ref={outer} data-testid="grid-scroll" tabIndex={0}
        role="region" aria-label="双色球历史走势及下一期选号"
        onPointerDown={e => { drag.current = { x: e.clientX, y: e.clientY, moved: false } }}
        onPointerMove={e => {
          const start = drag.current
          if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 7) start.moved = true
        }}
        onPointerCancel={() => { if (drag.current) drag.current.moved = true }}>
        <div className={'matrix' + (zoom ? ' zoom' : '')} ref={inner}
          style={{ '--pick-ratio': pickerHeight } as CSSProperties}>
          <div className="matrix-row number-head" aria-hidden="true">
            <div className="fixed-col">期号</div>
            {columns.map(c => <div className={'cell ' + c.color} key={c.id}>{c.label}</div>)}
          </div>
          <div className="plot">
            {connected && <svg className="connections" aria-hidden="true" preserveAspectRatio="none"
              viewBox={'0 0 49 ' + (history.length + pickerHeight)}>
              {lines.map(({ color, x1, y1, x2, y2, forecast }, i) => (
                <line key={i} x1={x1} y1={y1} x2={x2} y2={y2}
                  data-testid={forecast ? 'forecast-line' : 'trend-line'}
                  className={color + (forecast ? ' forecast' : '')} vectorEffect="non-scaling-stroke" />
              ))}
            </svg>}
            {history.map(draw => <DrawRow key={draw.code} draw={draw} highlight={highlight} />)}
            <div className="matrix-row picker" data-testid="pick-row">
              <div className="fixed-col"><PenLine size={14} />下一期</div>
              {columns.map(c => {
                const checked = chosen.includes(c)
                return (
                  <button key={c.id} type="button" className={'cell ' + c.color} data-ball={c.id}
                    aria-label={(c.color === 'red' ? '红球 ' : '蓝球 ') + c.label}
                    aria-pressed={checked} onClick={e => {
                      if (e.detail && drag.current?.moved) return
                      onPick(c.color, c.n)
                    }}><span className="digit">{c.label}</span></button>
                )
              })}
            </div>
          </div>
        </div>
      </div>
      <div className="grid-notes">
        <div className="legend">
          <span><i className="red" />红球</span><span><i className="blue" />蓝球</span>
          {connected && <span><i className="dashed" />{adjacent ? '试选连线' : '试选连线暂停'}</span>}
        </div>
        {away ? <button type="button" onClick={() => { outer.current!.scrollTop = outer.current!.scrollHeight }}>
          <ArrowDownToLine size={14} />回到选号</button> :
          <>
            <HighlightSwitch value={link} onChange={onLink} />
            <span className="usage"><MousePointerClick size={15} />
              {connected && !adjacent ? '需要包含上期开奖才会显示试选连线' :
                <>点击下一期号码试选{connected && <span className="wide-note">，选满六个红球后显示红色虚线</span>}</>}
            </span>
          </>}
      </div>
    </>
  )
}
