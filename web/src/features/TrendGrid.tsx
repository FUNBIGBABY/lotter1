import { memo, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent } from 'react'
import { ArrowDownToLine, MousePointerClick, PenLine } from 'lucide-react'
import { buildLines, columns, pickerHeight } from '../domain/chart'
import { excludedBall, lockedBall, type Picker } from './usePicker'
import { LockBadge, PickerTools, PickRules } from './PickerTools'
import { hasResult, type Draw } from '../domain/draw'
import { HighlightSwitch } from './HighlightSwitch'
import { eraseTarget, type Point } from '../domain/marks'
import type { AnalysisControls } from './useAnalysis'
import { MarkLayer } from './MarkLayer'

type GridProps = {
  analysis: AnalysisControls
  next: Draw
  picker: Picker
  connected: boolean
  link: boolean
  onLink: () => void
  zoom: boolean
}

const jumps = [
  { col: 0, label: '红 01' }, { col: 8, label: '红 09' },
  { col: 16, label: '红 17' }, { col: 24, label: '红 25' },
  { col: 33, label: '蓝 01' }, { col: 41, label: '蓝 09' },
]

const DrawRow = memo(function DrawRow({ draw, highlight, editing }: {
  draw: Draw; highlight: Set<string>; editing: boolean
}) {
  const valid = hasResult(draw)
  const Cell = editing ? 'button' : 'div'
  return (
    <div className="matrix-row history-row" data-code={draw.code} data-testid="draw-row">
      <div className="fixed-col" title={draw.date}>{draw.code}</div>
      {columns.map(({ color, n, id, label }) => {
        const hit = valid && (color === 'red' ? draw.reds.includes(n) : draw.blue === n)
        const linked = highlight.has(id)
        return (
          <Cell key={id} data-ball={id} className={'cell ' + color}
            data-hit={hit} data-linked={linked} role={editing ? undefined : 'img'}
            tabIndex={editing ? -1 : undefined}
            aria-label={draw.code + ' 期' + (color === 'red' ? '红球' : '蓝球') + label + (hit ? ' 已开出' : '')}>
            <span className="digit">{label}</span>
          </Cell>
        )
      })}
      {!valid && <span className="pending">待开奖</span>}
    </div>
  )
})

function locateCell(target: EventTarget): Point | null {
  if (!(target instanceof Element)) return null
  const cell = target.closest<HTMLElement>('[data-ball]')
  const code = cell?.closest<HTMLElement>('[data-code]')?.dataset.code
  if (!cell || !code) return null
  const column = columns.find(c => c.id === cell.dataset.ball)
  return column ? { code, color: column.color, n: column.n } : null
}

function stepGrid(event: KeyboardEvent<HTMLDivElement>) {
  const cell = event.target as HTMLElement
  if (!cell.dataset.ball || !cell.parentElement) return
  const row = cell.parentElement
  const index = Array.prototype.indexOf.call(row.children, cell)
  const directions: Record<string, Element | null | undefined> = {
    ArrowUp: row.previousElementSibling?.children[index],
    ArrowDown: row.nextElementSibling?.children[index],
    ArrowLeft: cell.previousElementSibling,
    ArrowRight: cell.nextElementSibling,
  }
  const nextCell = directions[event.key]
  if (nextCell instanceof HTMLButtonElement) {
    event.preventDefault()
    nextCell.focus()
  }
}

export function TrendGrid({ analysis, next, picker, connected, link, zoom, onLink }: GridProps) {
  const { history, editor, dispatch, visible } = analysis
  const draft = picker.draft.pick
  const editing = editor.tool !== null
  const [hover, setHover] = useState<Point | null>(null)
  const outer = useRef<HTMLDivElement>(null)
  const inner = useRef<HTMLDivElement>(null)
  const [overflow, setOverflow] = useState(false)
  const [away, setAway] = useState(false)
  const [jump, setJump] = useState(0)
  const pendingJump = useRef(0)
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
    return () => {
      observer.disconnect()
      view.removeEventListener('scroll', measure)
      cancelAnimationFrame(pendingJump.current)
    }
  }, [])

  useLayoutEffect(() => {
    const el = outer.current!
    el.scrollTop = el.scrollHeight
  }, [history])

  function jumpTo(col: number) {
    const el = outer.current!
    const size = inner.current!.querySelector('.cell')!.getBoundingClientRect().width
    const left = size * col
    cancelAnimationFrame(pendingJump.current)
    el.scrollLeft = left
    // A final momentum delta can arrive after a tap interrupts a horizontal swipe.
    // Re-align once after the compositor catches up, unless a new gesture started.
    pendingJump.current = requestAnimationFrame(() => {
      pendingJump.current = requestAnimationFrame(() => { el.scrollLeft = left })
    })
  }

  function activateCell(event: MouseEvent<HTMLDivElement>) {
    if (event.detail && drag.current?.moved) return
    const point = locateCell(event.target)
    if (!point) return
    if (!editing) {
      if (point.code === next.code) picker.choose(point.color, point.n)
      return
    }
    if (editor.hidden) return
    if (editor.tool === 'erase') {
      const rect = event.currentTarget.querySelector('.mark-layer')?.getBoundingClientRect()
      const id = eraseTarget(visible, point, rect && event.detail ? {
        x: event.clientX - rect.left, y: event.clientY - rect.top,
        columnWidth: rect.width / 49, rowHeight: rect.height / (history.length + pickerHeight),
      } : undefined)
      if (id) dispatch({ type: 'erase', id })
      return
    }
    setHover(null)
    const id = crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join('-')
    dispatch({ type: 'draw', point, id })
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
        onPointerDown={e => {
          cancelAnimationFrame(pendingJump.current)
          drag.current = { x: e.clientX, y: e.clientY, moved: false }
        }}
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
          <div className="plot" onClick={activateCell} onKeyDown={editing ? stepGrid : undefined}
            onPointerOver={editor.start ? e => {
              if (e.pointerType === 'mouse') setHover(locateCell(e.target))
            } : undefined}
            onPointerLeave={() => setHover(null)}>
            {connected && <svg className="connections" aria-hidden="true" preserveAspectRatio="none"
              viewBox={'0 0 49 ' + (history.length + pickerHeight)}>
              {lines.map(({ color, x1, y1, x2, y2, forecast }, i) => (
                <line key={i} x1={x1} y1={y1} x2={x2} y2={y2}
                  data-testid={forecast ? 'forecast-line' : 'trend-line'}
                  className={color + (forecast ? ' forecast' : '')} vectorEffect="non-scaling-stroke" />
              ))}
            </svg>}
            <MarkLayer analysis={analysis} hover={hover} />
            {history.map(draw => <DrawRow key={draw.code} draw={draw} highlight={highlight} editing={editing} />)}
            <div className="matrix-row picker" data-code={next.code} data-testid="pick-row"
              data-mode={editing ? 'mark' : picker.mode}>
              <div className="fixed-col"><PenLine size={14} />下一期</div>
              {columns.map(c => {
                const checked = chosen.includes(c)
                const locked = lockedBall(picker.draft, c.color, c.n)
                const excluded = excludedBall(picker.draft, c.color, c.n)
                const suffix = locked ? ' 已锁定' : excluded ? ' 已排除' : ''
                return (
                  <button key={c.id} type="button" className={'cell ' + c.color} data-ball={c.id}
                    disabled={!editing && picker.blocked}
                    data-locked={locked} data-excluded={excluded}
                    aria-label={(c.color === 'red' ? '红球 ' : '蓝球 ') + c.label + suffix}
                    aria-pressed={checked}><span className="digit">{c.label}{locked && <LockBadge />}</span></button>
                )
              })}
            </div>
          </div>
        </div>
      </div>
      <div className="grid-notes">
        {!editing && !away && <PickerTools picker={picker} />}
        <div className="legend">
          <span><i className="red" />红球</span><span><i className="blue" />蓝球</span>
          {connected && <span><i className="dashed" />{adjacent ? '试选连线' : '试选连线暂停'}</span>}
        </div>
        {away ? <button type="button" onClick={() => { outer.current!.scrollTop = outer.current!.scrollHeight }}>
          <ArrowDownToLine size={14} />回到选号</button> :
          <>
            <HighlightSwitch value={link} onChange={onLink} />
            <span className="usage"><MousePointerClick size={15} />
              {editing ? '标记模式 · 点「完成」后继续选号' :
                picker.mode !== 'pick' ? '规则仅对当前这一注生效' :
                connected && !adjacent ? '需要包含上期开奖才会显示试选连线' :
                <>点击下一期号码试选{connected && <span className="wide-note">，选满六个红球后显示红色虚线</span>}</>}
            </span>
          </>}
      </div>
      {!editing && !away && <PickRules picker={picker} />}
    </>
  )
}
