import { ChevronDown } from 'lucide-react'
import { useMemo } from 'react'
import { digits } from '../domain/chart'
import { frequencyRank, ticketFacts } from '../domain/ticketFacts'
import type { Ticket } from '../domain/tickets'
import './ticketFacts.css'

type Props = {
  tickets: readonly Ticket[]
  stats?: { sample_size: number; red_counts: readonly number[]; blue_counts: readonly number[] }
}

function groups(values: number[][]) {
  return values.map(group => group.map(digits).join('、')).join(' / ') || '无'
}

function byNumber(counts: readonly number[]) {
  return new Map(frequencyRank(counts).map(ball => [ball.number, ball]))
}

export function TicketFacts({ tickets, stats }: Props) {
  // Rank the full pool once per snapshot, before looking up any selected ball.
  const ranks = useMemo(() => stats && stats.sample_size > 0 ? {
    red: byNumber(stats.red_counts), blue: byNumber(stats.blue_counts), size: stats.sample_size,
  } : null, [stats])
  if (!tickets.length) return null
  const facts = tickets.map(ticketFacts)
  const single = tickets.length === 1
  return <details className="ticket-facts" data-testid="ticket-facts">
    <summary>
      {single ? <>本注核算 · 和值 {facts[0].sum} · 奇偶 {facts[0].odd}:{6 - facts[0].odd}</>
        : <>逐注核算 · 共 {tickets.length} 注</>}
      <ChevronDown size={15} aria-hidden="true" />
    </summary>
    {tickets.map(({ reds, blue }, index) => {
      const { sum, span, odd, small, zones, runs, tails } = facts[index]
      const name = single ? '本注' : '第 ' + (index + 1) + ' 注'
      const balls = ranks && [...reds.map(n => ranks.red.get(n)!), ranks.blue.get(blue)!]
      return <div key={index} className="ticket-fact-row">
        {!single && <h4>{name}</h4>}
        <dl className="ticket-metrics" aria-label={name + '红球分布'}>
          <div><dt>和值</dt><dd>{sum}</dd></div>
          <div><dt>跨度</dt><dd>{span}</dd></div>
          <div><dt>奇偶</dt><dd>{odd}:{6 - odd}</dd></div>
          <div><dt>小大</dt><dd>{small}:{6 - small}</dd></div>
          <div><dt>三区</dt><dd>{zones.join(':')}</dd></div>
        </dl>
        <dl className="ticket-groups">
          <div><dt>连号</dt><dd>{groups(runs)}</dd></div>
          <div><dt>同尾</dt><dd>{groups(tails)}</dd></div>
        </dl>
        {balls && <table aria-label={name + '开出次数和同色排名'}>
          <thead><tr>
            <th scope="col">球号</th>
            {balls.map((ball, i) => <th scope="col" key={i}>{i === 6 ? '蓝' : '红'}{digits(ball.number)}</th>)}
          </tr></thead>
          <tbody>
            <tr><th scope="row">次数</th>{balls.map((ball, i) => <td key={i}>{ball.count}</td>)}</tr>
            <tr><th scope="row">名次</th>{balls.map((ball, i) => <td key={i}>{ball.rank}</td>)}</tr>
          </tbody>
        </table>}
      </div>
    })}
    <small>红球小号为 01–16，三区以 11、22 为界。
      {ranks && <>按本次 {ranks.size} 期的开出次数在同色球中从高到低排名，同频并列。</>}
    </small>
  </details>
}
