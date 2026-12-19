import { ChevronDown } from 'lucide-react'
import type { components } from '../data/api.generated'
import { digits } from '../domain/chart'
import type { Draw } from '../domain/draw'
import { frequentReds, ticketPairs } from '../domain/solveCheck'
import { ticketFacts } from '../domain/ticketFacts'
import type { Ticket } from '../domain/tickets'
import './solveEvidence.css'

type Api = components['schemas']
type Rule = Api['SolveRule']
type Preview = { spec: Api['SolveSpec']; previous?: Draw; interpretation?: { evidence: string[] }; focus?: readonly boolean[] }
type Evidence = { result: Api['SolveResult']; tickets: readonly Ticket[]; stats: Api['DrawFrequencies'] }
const balls = (values: readonly number[]) => values.map(digits).join('、')

function describe({ kind, values }: Rule) {
  const [a, b] = values
  switch (kind) {
    case 'odd': return '红球 ' + a + ' 奇 ' + (6 - a) + ' 偶'
    case 'small': return '红球 ' + a + ' 小 ' + (6 - a) + ' 大（01–16 为小）'
    case 'zones': return '红球三区 ' + values.join(':') + '（以 11、22 分界）'
    case 'sum':
    case 'span': return (kind === 'sum' ? '和值 ' : '跨度 ') + (a === b ? a : a + '–' + b)
    case 'run': return a === 1 ? '红球不连号' : '红球最多 ' + a + ' 个连续'
    case 'blue_odd': return a ? '蓝球为奇数' : '蓝球为偶数'
    case 'keep_red': return '保留红球 ' + balls(values)
    case 'avoid_red': return '排除红球 ' + balls(values)
    case 'keep_blue': return '蓝球取 ' + values.map(digits).join(' 或 ')
    case 'avoid_blue': return '排除蓝球 ' + balls(values)
    case 'overlap': return '任意两注最多重 ' + a + ' 个红球'
    case 'distinct_blue': return '蓝球各不相同'
    case 'avoid_previous': return '避开上期全部同色号码'
    case 'frequency': return '至少 ' + a + ' 个红球各开出至少 ' + b + ' 次'
  }
}

function scope(rule: Rule) {
  if (rule.target) return '第 ' + rule.target + ' 注'
  return rule.kind === 'overlap' || rule.kind === 'distinct_blue' ? '整组' : '每注'
}

function ByTicket({ spec }: Pick<Preview, 'spec'>) {
  if (spec.count === 1 || !spec.rules.some(r => r.target)) return null
  const summary = (rules: Rule[]) => rules.map(r => (r.soft ? '尽量' : '必须') + describe(r)).join('，')
  const group = spec.rules.filter(r => scope(r) === '整组')
  return <details className="plan-by-ticket" data-testid="plan-by-ticket">
    <summary>逐注对照（含共用条件）<ChevronDown size={15} aria-hidden /></summary>
    <dl>
      {Array.from({ length: spec.count }, (_, i) => {
        const applicable = spec.rules.filter(r => r.target === i + 1 || scope(r) === '每注')
        return <div key={i}><dt>第 {i + 1} 注</dt><dd>{summary(applicable) || '没有单注限制'}</dd></div>
      })}
      {group.length > 0 && <div><dt>整组</dt><dd>{summary(group)}</dd></div>}
    </dl>
  </details>
}

function Previous({ code, draw }: { code: string; draw: Pick<Draw, 'reds' | 'blue'> }) {
  return <div className="solve-previous">上期 {code} · 红 {balls(draw.reds)} · 蓝 {digits(draw.blue!)}</div>
}

export function SolvePreview({ spec, previous, interpretation, focus }: Preview) {
  return <section className="solve-preview" data-testid="solve-preview">
    <strong>本机求解 · {spec.count} 注</strong>
    {interpretation && <ByTicket spec={spec} />}
    <ul data-testid={interpretation && 'plan-evidence'}>{spec.rules.map((rule, i) => <li key={i}>
      <b>{rule.soft ? '尽量' : '必须'}</b>{scope(rule)} · {describe(rule)}
      {interpretation && focus?.[i] && <span className="plan-focus" data-testid="plan-focus">请重点核对</span>}
      {interpretation && <small className="plan-source">原话「{interpretation.evidence[i]}」</small>}
    </li>)}</ul>
    {previous?.blue && <Previous code={previous.code} draw={previous} />}
    {spec.rules.some(rule => rule.soft) && <small>尽量满足的条件允许未达成。必须满足的条件不会放宽。</small>}
  </section>
}

function actual(rule: Rule, ticket: Ticket, facts: ReturnType<typeof ticketFacts>, { result, stats }: Evidence) {
  switch (rule.kind) {
    case 'odd': return facts.odd + ' 奇 ' + (6 - facts.odd) + ' 偶'
    case 'small': return facts.small + ' 小 ' + (6 - facts.small) + ' 大'
    case 'zones': return facts.zones.join(':')
    case 'sum': return facts.sum
    case 'span': return facts.span
    case 'run': return facts.runs.length ? '最长 ' + Math.max(...facts.runs.map(run => run.length)) + ' 连' : '无连号'
    case 'keep_blue':
    case 'avoid_blue':
    case 'blue_odd': return '蓝 ' + digits(ticket.blue)
    case 'keep_red':
    case 'avoid_red': {
      const matches = rule.values.filter(n => ticket.reds.includes(n))
      return matches.length ? '含红 ' + balls(matches) : '均未选入'
    }
    case 'avoid_previous': {
      const reds = ticket.reds.filter(n => result.previous!.reds.includes(n))
      return [reds.length && '红 ' + balls(reds), ticket.blue === result.previous!.blue && '蓝 ' + digits(ticket.blue)]
        .filter(Boolean).join('、') || '无同色重号'
    }
    case 'frequency': return frequentReds(ticket, stats, rule.values[1])
      .map(n => '红 ' + digits(n) + '（' + stats.red_counts[n - 1] + ' 次）').join('、') || '无符合号码'
  }
}

export function SolveEvidence(props: Evidence) {
  const { result, tickets, stats } = props
  const { spec, met, previous, previous_issue: issue, requests, fallback } = result
  const pairs = ticketPairs(tickets)
  const max = Math.max(...pairs.map(pair => pair.reds.length))
  const blues = new Set(tickets.map(ticket => ticket.blue)).size
  const facts = tickets.map(ticketFacts)
  const missed = spec.rules.filter((_, i) => !met[i])
  return <section className="solve-evidence" data-testid="solve-evidence">
    <div className="solve-status">已核验 {spec.rules.length} 项条件 · {requests ? 'DeepSeek 请求 ' + requests + ' 次' : '本机免费'}</div>
    {fallback && <div>仅展示本机核算，已保留通过核验的号码。</div>}
    {pairs.length > 0 && <div className="solve-pairs">
      <span>共 {pairs.length} 对 · 最多重 {max} 个红球</span><span>{blues} 个不同蓝球</span>
    </div>}
    {missed.length > 0 && <div className="solve-missed">有 {missed.length} 项「尽量」条件未满足
      <ul>{missed.map((rule, i) => <li key={i}>{scope(rule)} · {describe(rule)}</li>)}</ul>
    </div>}
    <details>
      <summary>查看逐项核验<ChevronDown size={15} aria-hidden /></summary>
      {issue && previous && <Previous code={issue} draw={previous} />}
      <ul className="solve-rules">{spec.rules.map((rule, i) => <li key={i}>
        <b>{rule.soft ? '尽量' : '必须'}</b>{scope(rule)} · {describe(rule)}
        <span className={met[i] ? 'solve-ok' : 'solve-failed'}>{met[i] ? '已满足' : '未满足'}</span>
        {rule.kind === 'frequency' && <div>已核实 {stats.sample_size} 期</div>}
        {rule.kind === 'overlap' ? <div>实际最多重 {max} 个红球</div>
          : rule.kind === 'distinct_blue' ? <div>{spec.count} 注共用 {blues} 个不同蓝球</div>
          : <div className="solve-values">{tickets.map((ticket, j) => (!rule.target || rule.target === j + 1) &&
            <span key={j}>第 {j + 1} 注 · {actual(rule, ticket, facts[j], props)}</span>)}</div>}
      </li>)}</ul>
    </details>
    {pairs.length > 0 && <details>
      <summary>查看全部 {pairs.length} 对红球交集<ChevronDown size={15} aria-hidden /></summary>
      <table aria-label="每两注的同色重号">
        <thead><tr><th scope="col">注序</th><th scope="col">相同红球</th><th scope="col">蓝球</th></tr></thead>
        <tbody>{pairs.map(({ first, second, reds, sameBlue }) => <tr key={first + '-' + second}>
          <th scope="row">{first} 与 {second}</th>
          <td>{reds.length ? reds.length + ' 个 · ' + balls(reds) : '无'}</td>
          <td>{sameBlue ? '相同' : '不同'}</td>
        </tr>)}</tbody>
      </table>
    </details>}
  </section>
}
