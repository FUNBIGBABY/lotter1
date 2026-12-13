import { digits, type Selection } from '../domain/chart'

export function Numbers({ pick }: { pick: Selection }) {
  return <span className="numbers">
    {pick.reds.map(n => <span key={n} className="ball red">{digits(n)}</span>)}
    {pick.blue !== null && <span className="ball blue">{digits(pick.blue)}</span>}
  </span>
}
