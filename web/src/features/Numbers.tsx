import { digits, type Color, type Selection } from '../domain/chart'
import type { Hits } from '../domain/tickets'

export type InspectBall = (color: Color, number: number) => void

export function Numbers({ pick, hits, inspect }: { pick: Selection; hits?: Hits; inspect?: InspectBall }) {
  if (inspect) {
    const ball = (color: Color, n: number) => {
      const label = '在图上查看' + (color === 'red' ? '红球 ' : '蓝球 ') + digits(n)
      return <button key={color + n} type="button" className={'ball ' + color} title={label} aria-label={label}
        onClick={() => inspect(color, n)}>{digits(n)}</button>
    }
    return <span className="numbers">{pick.reds.map(n => ball('red', n))}{pick.blue !== null && ball('blue', pick.blue)}</span>
  }
  return <span className="numbers">
    {pick.reds.map(n => <span key={n} className="ball red" role={hits ? 'img' : undefined} data-hit={hits?.reds.includes(n)}
      aria-label={hits && '红球 ' + digits(n) + (hits.reds.includes(n) ? ' 命中' : ' 未中')}>{digits(n)}</span>)}
    {pick.blue !== null && <span className="ball blue" role={hits ? 'img' : undefined} data-hit={hits?.blue}
      aria-label={hits && '蓝球 ' + digits(pick.blue) + (hits.blue ? ' 命中' : ' 未中')}>{digits(pick.blue)}</span>}
  </span>
}
