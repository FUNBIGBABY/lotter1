import { digits, type Selection } from '../domain/chart'
import type { Hits } from '../domain/tickets'

export function Numbers({ pick, hits }: { pick: Selection; hits?: Hits }) {
  return <span className="numbers">
    {pick.reds.map(n => <span key={n} className="ball red" data-hit={hits?.reds.includes(n)}>{digits(n)}</span>)}
    {pick.blue !== null && <span className="ball blue" data-hit={hits?.blue}>{digits(pick.blue)}</span>}
  </span>
}
