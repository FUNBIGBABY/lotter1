import { memo, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent } from 'react'
import { ArrowDownToLine, MousePointerClick, PenLine } from 'lucide-react'
import { newId } from '../domain/book'
import { buildLines, canForecast, columns, countHits, empty, pickerHeight, type Color, type Selection } from '../domain/chart'
import type { ChartSpotlight } from '../domain/chartSpotlight'
import type { Draft } from '../domain/picker'
import { assistantEnabled } from '../trialModes'
import { excludedBall, lockedBall, type Picker } from './usePicker'
import { LockBadge, PickerTools, PickRules } from './PickerTools'
import { hasResult, type Draw } from '../domain/draw'
import { HighlightSwitch } from './HighlightSwitch'
import { eraseTarget, type Point } from '../domain/marks'
import type { AnalysisControls } from './useAnalysis'
import { MarkLayer, type MarkPlot } from './MarkLayer'

export type CandidateRows = {
  main: Draft
  candidates: readonly { id: string; draft: Draft }[]
  active: string | null
  focus: (id: string | null) => void
  choose: (id: string | null, color: Color, n: number) => void
}

type GridProps = { connected: boolean; zoom: boolean; locate?: Point | null } & ({
  analysis: AnalysisControls
  next: Draw | null
  picker: Picker
  rows?: CandidateRows
  link: boolean
  onLink: () => void
  spotlight?: never
} | {
  analysis: MarkPlot
  spotlight?: ChartSpotlight
  next?: never
  picker?: never
  rows?: never
  link?: never
  onLink?: never
})

const jumps = [
  { col: 0, label: '红 01' }, { col: 8, label: '红 09' },
  { col: 16, label: '红 17' }, { col: 24, label: '红 25' },
  { col: 33, label: '蓝 01' }, { col: 41, label: '蓝 09' },
]

const DrawRow = memo(function DrawRow({ draw, column }: { draw: Draw; column?: string }) {
  const valid = hasResult(draw)
  return (
    <div className="matrix-row history-row" role="row" data-code={draw.code} data-testid="draw-row">
      <div className="fixed-col" role="rowheader" title={draw.date}>
        {draw.code}
        {!valid ? <span className="pending">{draw.resultState === 'review' ? '核验中' : '待开奖'}</span> :
          draw.gapBefore ? <span className="pending">不连续</span> :
            (draw.resultVersion ?? 0) > 1 && <span className="pending">已更正</span>}
      </div>
      {columns.map(({ color, n, id, label }) => {
        const hit = valid && (color === 'red' ? draw.reds.includes(n) : draw.blue === n)
        const marked = valid && draw.resultState === 'verified' && column === id
        return (
          <div key={id} data-ball={id} className={'cell ' + color}
            data-hit={hit} data-spotlight={marked ? hit ? 'hit' : 'miss' : undefined} role="gridcell" tabIndex={-1}
            aria-label={draw.code + ' 期' + (color === 'red' ? '红球' : '蓝球') + label +
              (hit ? ' 已开出' : marked ? ' 未开出' : '') + (marked ? ' 高亮' : '')}>
            <span className="digit">{label}</span>
          </div>
        )
      })}
    </div>
  )
})

function selected(pick: Selection, { color, n }: typeof columns[number]) {
  return color === 'red' ? pick.reds.includes(n) : pick.blue === n
}

const PickerCells = memo(function PickerCells({ draft, disabled }: { draft: Draft; disabled: boolean }) {
  return columns.map(c => {
    const locked = lockedBall(draft, c.color, c.n)
    const excluded = excludedBall(draft, c.color, c.n)
    const suffix = locked ? ' 已锁定' : excluded ? ' 已排除' : ''
    return (
      <button key={c.id} type="button" className={'cell ' + c.color} data-ball={c.id}
        disabled={disabled} data-locked={locked} data-excluded={excluded}
        aria-label={(c.color === 'red' ? '红球 ' : '蓝球 ') + c.label + suffix}
        aria-pressed={selected(draft.pick, c)}><span className="digit">{c.label}{locked && <LockBadge />}</span></button>
    )
  })
})

function ComparisonRows({ rows, code, editing, picker }: {
  rows: CandidateRows; code: string; editing: boolean; picker: Picker
}) {
  return [{ id: null, draft: rows.main }, ...rows.candidates].map(({ id, draft }, index) => {
    const main = id === null
    const active = rows.active === id
    const label = main ? '主选号行' : 'AI 选号 ' + index
    // Only the permanent row has an issue code resolvable by the marking tools.
    return <div className="matrix-row picker" role="group" aria-label={label}
      key={id ?? 'main'} data-code={main ? code : undefined} data-candidate-id={id}
      data-testid={main ? 'pick-row' : 'candidate-row'} data-active={active}
      data-mode={editing ? 'mark' : picker.mode} inert={editing && !main}>
      <button type="button" className="fixed-col" aria-label={main ? '聚焦主选号行' : '聚焦 ' + label}
        title={active ? '正在编辑' : '切换至' + label} aria-pressed={active} disabled={editing || picker.blocked}>
        {main ? <><PenLine size={14} />下一期{draft.origin === 'ai' && <small>AI</small>}</> : label}
      </button>
      <PickerCells draft={draft} disabled={!editing && picker.blocked} />
    </div>
  })
}

// A scroll, column highlight or mark edit can leave all 693 historical segments unchanged.
const Connections = memo(function Connections({ history, next, selection, height, activeRow }: {
  history: readonly Draw[]; next: Draw | null; selection: Selection; height: number; activeRow: number
}) {
  return <svg className="connections" aria-hidden="true" preserveAspectRatio="none"
    viewBox={'0 0 49 ' + height}>
    {buildLines(history, next, selection, activeRow).map(({ color, x1, y1, x2, y2, forecast }, i) => (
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

function centerCell(view: HTMLDivElement, cell: HTMLElement) {
  const rect = view.getBoundingClientRect()
  const ball = cell.getBoundingClientRect()
  const head = view.querySelector('.number-head .fixed-col')!.getBoundingClientRect()
  view.scrollLeft += ball.left + ball.width / 2 - (rect.right + head.right) / 2
  view.scrollTop += ball.top + ball.height / 2 - (rect.bottom + head.bottom) / 2
}

function revealPicker(view: HTMLDivElement) {
  const active = view.querySelector('.picker[data-active=true]')
  if (!active) {
    view.scrollTop = view.scrollHeight
    return
  }
  // A comparison can be taller than the viewport. Reveal only the selected
  // row, keeping both the current horizontal position and other rows in view.
  const rect = active.getBoundingClientRect()
  const header = view.querySelector('.number-head')!.getBoundingClientRect()
  const bottom = view.getBoundingClientRect().top + view.clientHeight
  if (rect.bottom > bottom) view.scrollTop += rect.bottom - bottom
  else if (rect.top < header.bottom) view.scrollTop += rect.top - header.bottom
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

export function TrendGrid(props: GridProps) {
  const { analysis, next = null, picker, connected, link, zoom, onLink, locate, spotlight } = props
  const { history, visible } = analysis
  const codes = useMemo(() => spotlight && new Set(spotlight.codes), [spotlight])
  const columnId = spotlight && spotlight.color + '-' + spotlight.number
  const editor = props.picker ? props.analysis.editor : null
  const replay = props.picker && props.analysis.replay
  const draft = picker?.draft.pick ?? empty
  const rows = assistantEnabled ? props.rows : undefined
  const activeRow = rows ? rows.candidates.findIndex(row => row.id === rows.active) + 1 : 0
  const plotHeight = history.length + (spotlight ? 0 : (1 + (rows?.candidates.length ?? 0)) * pickerHeight)
  const editing = !!editor?.tool
  const [hover, setHover] = useState<Point | null>(null)
  const outer = useRef<HTMLDivElement>(null)
  const inner = useRef<HTMLDivElement>(null)
  const normalScroll = useRef({ history, left: 0, top: 0, restore: false })
  const [overflow, setOverflow] = useState(false)
  const [away, setAway] = useState(false)
  const [jump, setJump] = useState(0)
  const pendingJump = useRef(0)
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null)
  const forecast = canForecast(history.at(-1), next)
  const hits = useMemo(() => connected ? null : countHits(history), [connected, history])
  const chosen = useMemo(() => columns.filter(c => selected(draft, c)), [draft])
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
    const pickerRow = content.querySelector('.picker[data-active=true]') ?? content.querySelector('.picker')
    // Zero hits still has a useful destination: the latest checked row.
    const highlighted = spotlight && (
      Array.from(content.querySelectorAll<HTMLElement>('[data-spotlight=hit]')).at(-1) ??
      Array.from(content.querySelectorAll<HTMLElement>('[data-spotlight=miss]')).at(-1)
    )
    let lastSize = ''
    let anchor = { column: 0, row: 0, atRight: false, atBottom: true }
    let width = 0, height = 0, pickTop = 0, pickBottom = 0
    const scroll = normalScroll.current
    if (spotlight) scroll.restore = true
    else if (scroll.restore) {
      view.scrollLeft = scroll.left
      if (scroll.history === history) view.scrollTop = scroll.top
      else revealPicker(view)
      scroll.restore = false
    } else revealPicker(view)
    function measure() {
      const maxX = view.scrollWidth - view.clientWidth
      const maxY = view.scrollHeight - view.clientHeight
      const size = [maxX, maxY, view.clientWidth, view.clientHeight].join('/')
      if (size !== lastSize) {
        width = column.getBoundingClientRect().width
        height = row.getBoundingClientRect().height
        if (pickerRow) {
          const rect = pickerRow.getBoundingClientRect()
          pickTop = rect.top - content.getBoundingClientRect().top
          pickBottom = rect.bottom - row.getBoundingClientRect().top
        }
        if (!width || !height) return
        if (highlighted) {
          cancelAnimationFrame(pendingJump.current)
          centerCell(view, highlighted)
        } else if (lastSize) {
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
      if (!spotlight) {
        scroll.history = history
        scroll.left = view.scrollLeft
        scroll.top = view.scrollTop
        setAway(view.scrollTop + view.clientHeight <= pickTop || view.scrollTop >= pickBottom)
      }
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
  }, [history, rows?.active, rows?.candidates.length, spotlight])

  // Run only for an explicit endpoint click. Browsing another range should not jump back.
  useLayoutEffect(() => {
    if (!locate) return
    const view = outer.current!
    const cell = view.querySelector<HTMLElement>('[data-code="' + locate.code + '"] [data-ball="' +
      locate.color + '-' + locate.n + '"]')
    if (!cell) return
    cancelAnimationFrame(pendingJump.current)
    centerCell(view, cell)
    cell.focus({ preventScroll: true })
    view.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [locate])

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
    if (!props.picker) return
    const { editor, dispatch } = props.analysis
    if (event.detail && drag.current?.moved) return
    if (rows && !editing && event.target instanceof Element) {
      const row = event.target.closest<HTMLElement>('.picker')
      if (!row || picker?.blocked) return
      const id = row.dataset.candidateId ?? null
      const ball = event.target.closest<HTMLElement>('[data-ball]')?.dataset.ball
      const column = columns.find(c => c.id === ball)
      if (column) rows.choose(id, column.color, column.n)
      else if (event.target.closest('.fixed-col')) rows.focus(id)
      return
    }
    const point = locateCell(event.target)
    if (!point) return
    if (!editing) {
      if (point.code === analysis.target) props.picker.choose(point.color, point.n)
      return
    }
    if (editor.hidden) return
    if (editor.tool === 'erase') {
      const rect = event.currentTarget.querySelector('.mark-layer')?.getBoundingClientRect()
      const id = eraseTarget(visible, point, rect && event.detail ? {
        x: event.clientX - rect.left, y: event.clientY - rect.top,
        columnWidth: rect.width / 49, rowHeight: rect.height / plotHeight,
      } : undefined)
      if (id) dispatch({ type: 'erase', id })
      return
    }
    setHover(null)
    dispatch({ type: 'draw', point, id: newId() })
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
        role="region" aria-label={spotlight ? '助手高亮的历史走势，只读' : !picker ? '第 ' + analysis.target + ' 期分析图' :
          replay ? '历史回放及目标期试选' : next ? '双色球历史走势及下一期选号' : '双色球历史走势及临时试选'}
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
            {columns.map((c, index) => <div className={'cell ' + c.color} key={c.id}
              data-highlight={c.id === columnId || undefined}>
              {hits && <span className="sr-only">{c.color === 'red' ? '红球' : '蓝球'}</span>}
              {c.label}
              {hits && <small data-frequency={c.id}>
                {hits.verified ? <><span className="sr-only">开出</span>{hits.counts[index]}<span className="sr-only">次</span></> : '—'}
              </small>}
            </div>)}
          </div>
          <div className="plot" onClick={picker ? activateCell : undefined} onKeyDown={editing ? stepGrid : undefined}
            onPointerOver={editor?.start ? e => {
              if (e.pointerType === 'mouse') setHover(locateCell(e.target))
            } : undefined}
            onPointerLeave={() => setHover(null)}>
            {connected && <Connections history={history} next={next} selection={forecast ? draft : empty}
              height={plotHeight} activeRow={activeRow} />}
            <MarkLayer analysis={analysis} height={plotHeight} start={editor?.start} hover={hover} />
            <div className="history-grid" role="grid" aria-label="各期开奖" aria-readonly={!editing}>
              {history.map(draw => <DrawRow key={draw.code} draw={draw}
                column={codes?.has(draw.code) ? columnId : undefined} />)}
            </div>
            {spotlight ? null : !picker ? <div className="matrix-row picker analysis-target" data-code={analysis.target} data-testid="analysis-target">
              <div className="fixed-col">{analysis.target}<small>目标期</small></div>
              {columns.map(c => <span key={c.id} className={'cell ' + c.color} data-ball={c.id} tabIndex={-1}
                aria-label={'目标期' + (c.color === 'red' ? '红球' : '蓝球') + c.label}>
                <span className="digit">{c.label}</span>
              </span>)}
            </div> : rows ? <ComparisonRows rows={rows} picker={picker} code={analysis.target} editing={editing} />
              : <div className="matrix-row picker" data-code={analysis.target} data-testid={next ? 'pick-row' : 'trial-row'}
              data-mode={editing ? 'mark' : picker.mode}>
              <div className="fixed-col"><PenLine size={14} />{replay ? '目标期' : next ? '下一期' : '试选'}</div>
              <PickerCells draft={picker.draft} disabled={!editing && picker.blocked} />
            </div>}
          </div>
        </div>
      </div>
      <div className="grid-notes">
        {picker && !editing && !away && <PickerTools picker={picker} />}
        <div className="legend">
          <span><i className="red" />红球</span><span><i className="blue" />蓝球</span>
          {connected && next && <span><i className="dashed" />{forecast ? '试选连线' : '试选连线暂停'}</span>}
        </div>
        {spotlight ? <span>实心球为开出 · 清除高亮后恢复选号</span> :
          away ? <button type="button" onClick={() => revealPicker(outer.current!)}>
          <ArrowDownToLine size={14} />{picker ? '回到选号' : '回到目标期'}</button> : !picker ?
          <span className="archive-legend">目标行保留当时的标记</span> :
          <>
            <HighlightSwitch value={link} onChange={onLink} />
            <span className="usage"><MousePointerClick size={15} />
              {editing ? '标记模式 · 点「完成」后继续选号' :
                replay && picker.blocked ? '图中保留揭晓前的试选号码' :
                picker.mode !== 'pick' ? '规则仅对当前这一注生效' :
                !next ? '点击试选行对照历史，暂不能加入号码单' :
                connected && !forecast ? '仅连接紧邻且已核实的上期开奖' :
                rows?.candidates.length ? '点左侧行名切换，只有当前行参与高亮和连线' :
                <>点击{replay ? '目标期' : '下一期'}号码试选{connected && <span className="wide-note">，选满六个红球后显示红色虚线</span>}</>}
            </span>
          </>}
      </div>
      {picker && !editing && !away && <PickRules picker={picker} />}
    </>
  )
}
