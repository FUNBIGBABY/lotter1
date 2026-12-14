import { pickerHeight } from '../domain/chart'
import { projectMarks, type Point } from '../domain/marks'
import type { AnalysisControls } from './useAnalysis'

export type MarkPlot = Pick<AnalysisControls, 'history' | 'target' | 'visible'>

export function MarkLayer({ analysis, start, hover }: { analysis: MarkPlot; start?: Point | null; hover: Point | null }) {
  const { history, target, visible } = analysis
  if (!visible.length && !start) return null
  const height = history.length + pickerHeight
  const anchor = start && projectMarks([
    { kind: 'circle', id: 'start', a: start },
    ...(hover ? [{ kind: 'circle' as const, id: 'hover', a: hover }] : []),
  ], history, target)
  const from = anchor?.[0]?.start
  const to = anchor?.[1]?.start
  const place = ({ x, y }: { x: number; y: number }) => ({
    left: x / 49 * 100 + '%', top: y / height * 100 + '%',
  })

  return (
    <div className="mark-layer" aria-hidden="true">
      <svg className="mark-lines" preserveAspectRatio="none" viewBox={'0 0 49 ' + height}>
        {visible.map(({ mark, start, end }) => end && (
          <line key={mark.id} data-testid="mark-line" vectorEffect="non-scaling-stroke"
            x1={start.x} y1={start.y} x2={end.x} y2={end.y} />
        ))}
        {from && to && <line className="sketch" vectorEffect="non-scaling-stroke"
          x1={from.x} y1={from.y} x2={to.x} y2={to.y} />}
      </svg>
      {visible.map(({ mark, start, end }) => end
        ? <span key={mark.id}>
            <i className="mark-end" style={place(start)} />
            <i className="mark-end" style={place(end)} />
          </span>
        : <i key={mark.id} className="mark-ring" data-testid="mark-circle" style={place(start)} />)}
      {from && <i className="mark-ring start-ring" data-testid="mark-start" style={place(from)} />}
    </div>
  )
}
