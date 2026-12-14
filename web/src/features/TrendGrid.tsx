import { memo, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent } from 'react'
import { ArrowDownToLine, MousePointerClick, PenLine } from 'lucide-react'
import { buildLines, canForecast, columns, countHits, empty, pickerHeight, type Selection } from '../domain/chart'
import { excludedBall, lockedBall, type Picker } from './usePicker'
import { LockBadge, PickerTools, PickRules } from './PickerTools'
import { hasResult, type Draw } from '../domain/draw'
import { HighlightSwitch } from './HighlightSwitch'
import { eraseTarget, type Point } from '../domain/marks'
import type { AnalysisControls } from './useAnalysis'
import { MarkLayer } from './MarkLayer'

type GridProps = {
  analysis: AnalysisControls
  next: Draw | null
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

const DrawRow = memo(function DrawRow({ draw }: { draw: Draw }) {
  const valid = hasResult(draw)
  return (
    <div className="matrix-row history-row" role="row" data-code={draw.code} data-testid="draw-row">
      <div className="fixed-col" role="rowheader" title={draw.date}>
        {draw.code}
        {!valid ? <span className="pending">{draw.resultState === 'review' ? '核验中' : '待开奖'}</span> :
          draw.gapBefore && <span className="pending">不连续</span>}
      </div>
      {columns.map(({ color, n, id, label }) => {
        const hit = valid && (color === 'red' ? draw.reds.includes(n) : draw.blue === n)
        return (
          <div key={id} data-ball={id} className={'cell ' + color}
            data-hit={hit} role="gridcell" tabIndex={-1}
            aria-label={draw.code + ' 期' + (color === 'red' ? '红球' : '蓝球') + label + (hit ? ' 已开出' : '')}>
            <span className="digit">{label}</span>
          </div>
        )
      })}
    </div>
  )
})

// A scroll, column highlight or mark edit can leave all 693 historical segments unchanged.
const Connections = memo(function Connections({ history, next, selection }: {
  history: readonly Draw[]; next: Draw | null; selection: Selection
}) {
  return <svg className="connections" aria-hidden="true" preserveAspectRatio="none"
    viewBox={'0 0 49 ' + (history.length + pickerHeight)}>
    {buildLines(history, next, selection).map(({ color, x1, y1, x2, y2, forecast }, i) => (
      <line key={i} x1={x1} y1={y1} x2={x2} y2={y2}
        data-testid={forecast ? 'forecast-line' : 'trend-line'}
        className={color + (forecast ? ' forecast' : '')} vectorEffect="non-scaling-stroke" />
    ))}
  </svg>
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
  if (!(cell instanceof HTMLButtonElement) && (event.key === 'Enter' || event.key === ' ')) {
    event.preventDefault()
    if (!event.repeat) cell.click()
    return
  }
  const row = cell.parentElement
  const index = Array.prototype.indexOf.call(row.children, cell)
  const above = row.previousElementSibling
  const below = row.nextElementSibling ?? row.parentElement?.nextElementSibling
  const directions: Record<string, Element | null | undefined> = {
    ArrowUp: (row.classList.contains('picker') ? above?.lastElementChild : above)?.children[index],
    ArrowDown: below?.children[index],
    ArrowLeft: cell.previousElementSibling,
    ArrowRight: cell.nextElementSibling,
  }
  const nextCell = directions[event.key]
  if (nextCell instanceof HTMLElement && nextCell.dataset.ball) {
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
  const forecast = canForecast(history.at(-1), next)
  const hits = useMemo(() => connected ? null : countHits(history), [connected, history])
  const chosen = useMemo(() => columns.filter(({ color, n }) =>
    color === 'red' ? draft.reds.includes(n) : draft.blue === n), [draft])
  // Update just the linked columns. A single pick shouldn't reconcile all 4,900 cells.
  useLayoutEffect(() => {
    if (!link || !chosen.length) return
    const selector = chosen.map(c => '.history-row [data-ball="' + c.id + '"]').join(',')
    const cells = inner.current!.querySelectorAll<HTMLElement>(selector)
    cells.forEach(cell => { cell.dataset.linked = 'true' })
    return () => cells.forEach(cell => { delete cell.dataset.linked })
  }, [chosen, link, history])

  useLayoutEffect(() => {
    const view = outer.current!
    const content = inner.current!
    const column = content.querySelector('.cell')!
    const row = content.querySelector('.history-row')!
    const pickerRow = content.querySelector('.picker')!
    let lastSize = ''
    let anchor = { column: 0, row: 0, atRight: false, atBottom: true }
    let width = 0, height = 0, pickHeight = 0
    view.scrollTop = view.scrollHeight
    function measure() {
      const maxX = view.scrollWidth - view.clientWidth
      const maxY = view.scrollHeight - view.clientHeight
      const size = [maxX, maxY, view.clientWidth, view.clientHeight].join('/')
      if (size !== lastSize) {
        width = column.getBoundingClientRect().width
        height = row.getBoundingClientRect().height
        pickHeight = pickerRow.getBoundingClientRect().height
        if (!width || !height) return
        if (lastSize) {
          // Rotation and zoom change cell dimensions and clamp pixel offsets.
          // Preserve the visible row/column, or follow the end of the grid.
          cancelAnimationFrame(pendingJump.current)
          view.scrollLeft = anchor.atRight ? maxX : anchor.column * width
          view.scrollTop = anchor.atBottom ? maxY : anchor.row * height
        }
        lastSize = size
        setOverflow(maxX > 1)
      }
      const offset = view.scrollLeft / width
      const atRight = maxX > 1 && maxX - view.scrollLeft <= 2
      const bottom = maxY - view.scrollTop
      anchor = { column: offset, row: view.scrollTop / height, atRight, atBottom: bottom <= 3 }
      setAway(bottom >= pickHeight)
      setJump(atRight && offset > 33 ? 41 : jumps.filter(j => j.col <= offset + 0.3).at(-1)?.col ?? 0)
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
      if (point.code === analysis.target) picker.choose(point.color, point.n)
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
      {hits && <div className="distribution-note" role="status">
        已统计 {hits.verified} / {history.length} 期 · {hits.verified ? '仅计入已核实的开奖' : '暂无已核实的开奖'}
      </div>}
      <div className={'grid-scroll' + (hits ? ' distribution' : '')} ref={outer} data-testid="grid-scroll" tabIndex={0}
        role="region" aria-label={next ? '双色球历史走势及下一期选号' : '双色球历史走势及临时试选'}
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
          <div className="matrix-row number-head" aria-hidden={!hits}>
            <div className="fixed-col">期号{hits && <small>次数</small>}</div>
            {columns.map((c, index) => <div className={'cell ' + c.color} key={c.id}>
              {hits && <span className="sr-only">{c.color === 'red' ? '红球' : '蓝球'}</span>}
              {c.label}
              {hits && <small data-frequency={c.id}>
                {hits.verified ? <><span className="sr-only">开出</span>{hits.counts[index]}<span className="sr-only">次</span></> : '—'}
              </small>}
            </div>)}
          </div>
          <div className="plot" onClick={activateCell} onKeyDown={editing ? stepGrid : undefined}
            onPointerOver={editor.start ? e => {
              if (e.pointerType === 'mouse') setHover(locateCell(e.target))
            } : undefined}
            onPointerLeave={() => setHover(null)}>
            {connected && <Connections history={history} next={next} selection={forecast ? draft : empty} />}
            <MarkLayer analysis={analysis} hover={hover} />
            <div className="history-grid" role="grid" aria-label="各期开奖" aria-readonly={!editing}>
              {history.map(draw => <DrawRow key={draw.code} draw={draw} />)}
            </div>
            <div className="matrix-row picker" data-code={analysis.target} data-testid={next ? 'pick-row' : 'trial-row'}
              data-mode={editing ? 'mark' : picker.mode}>
              <div className="fixed-col"><PenLine size={14} />{next ? '下一期' : '试选'}</div>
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
          {connected && next && <span><i className="dashed" />{forecast ? '试选连线' : '试选连线暂停'}</span>}
        </div>
        {away ? <button type="button" onClick={() => { outer.current!.scrollTop = outer.current!.scrollHeight }}>
          <ArrowDownToLine size={14} />回到选号</button> :
          <>
            <HighlightSwitch value={link} onChange={onLink} />
            <span className="usage"><MousePointerClick size={15} />
              {editing ? '标记模式 · 点「完成」后继续选号' :
                picker.mode !== 'pick' ? '规则仅对当前这一注生效' :
                !next ? '点击试选行对照历史，暂不能加入号码单' :
                connected && !forecast ? '仅连接紧邻且已核实的上期开奖' :
                <>点击下一期号码试选{connected && <span className="wide-note">，选满六个红球后显示红色虚线</span>}</>}
            </span>
          </>}
      </div>
      {!editing && !away && <PickRules picker={picker} />}
    </>
  )
}
