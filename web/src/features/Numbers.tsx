import { digits, type Selection } from '../domain/chart'
import type { Hits } from '../domain/tickets'

export function Numbers({ pick, hits }: { pick: Selection; hits?: Hits }) {
  return <span className="numbers">
    {pick.reds.map(n => <span key={n} className="ball red" role={hits ? 'img' : undefined} data-hit={hits?.reds.includes(n)}
      aria-label={hits && '红球 ' + digits(n) + (hits.reds.includes(n) ? ' 命中' : ' 未中')}>{digits(n)}</span>)}
    {pick.blue !== null && <span className="ball blue" role={hits ? 'img' : undefined} data-hit={hits?.blue}
      aria-label={hits && '蓝球 ' + digits(pick.blue) + (hits.blue ? ' 命中' : ' 未中')}>{digits(pick.blue)}</span>}
  </span>
}
