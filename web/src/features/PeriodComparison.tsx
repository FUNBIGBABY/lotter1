import { ArrowLeftRight } from 'lucide-react'
import { digits } from '../domain/chart'
import type { PeriodComparison, RateChange } from '../domain/periodComparison'
import './periodComparison.css'

type Window = PeriodComparison['recent']

const percent = (count: number, n: number) => Number((100 * count / n).toFixed(2)) + '%'
const delta = (n: number) => (n > 0 ? '+' : '') + Number(n.toFixed(2))
const mean = (n: number) => (Math.round(n * 10) / 10).toFixed(1)

function Sample({ data }: { data: Window }) {
  return <div>
    <b>{data.label}</b>
    <span>{data.first}{data.size > 1 && ' – ' + data.last}</span>
    <span>已核实 {data.verified} / {data.size} 期</span>
    {!!data.skipped && <strong>跳过 {data.skipped} 期</strong>}
    {!!data.gaps && <strong>{data.gaps} 处断档</strong>}
  </div>
}

function movement(points: number) {
  return points ? (points > 0 ? '上升' : '下降') + ' ' + Number(Math.abs(points).toFixed(2)) + ' 个百分点' : '持平'
}

function Change({ comparison, color }: { comparison: PeriodComparison; color: 'red' | 'blue' }) {
  const rows = comparison[color]
  const { baseline, recent, number } = comparison
  const ball = rows.find(row => row.number === number)
  const label = color === 'red' ? '红球' : '蓝球'
  function extreme(value: RateChange) {
    const group = rows.filter(row => row.points === value.points)
    const rank = value.points > 0 ? '升幅最大' : '降幅最大'
    return <div>
      {group.map(row => digits(row.number)).join('、')}{group.length > 1 ? ' 并列' : ' '}{rank}
      <strong>{delta(value.points)} 个百分点</strong>
    </div>
  }
  return <section className={'period-focus ' + color}>
    <b>{label}{ball && ' ' + digits(ball.number)} · 出现率</b>
    {ball ? <div>
      {ball.baseline} / {baseline.verified}（{percent(ball.baseline, baseline.verified)}） → {' '}
      {ball.recent} / {recent.verified}（{percent(ball.recent, recent.verified)}）
      <strong>{movement(ball.points)}</strong>
    </div> : !rows[0].points ? <div>各号码出现率均持平。</div> :
      <>{extreme(rows[0])}{extreme(rows.at(-1)!)}</>}
    <details>
      <summary>查看全部{label}变化</summary>
      <table>
        <thead><tr><th>号码</th><th>{baseline.label}</th><th>{recent.label}</th><th>百分点</th></tr></thead>
        <tbody>{rows.map(row => <tr key={row.number}>
          <th scope="row">{digits(row.number)}</th>
          <td>{row.baseline} 次 <small>{percent(row.baseline, baseline.verified)}</small></td>
          <td>{row.recent} 次 <small>{percent(row.recent, recent.verified)}</small></td>
          <td>{delta(row.points)}</td>
        </tr>)}</tbody>
      </table>
    </details>
  </section>
}

function Shape({ baseline, recent }: PeriodComparison) {
  const samples = [baseline, recent]
  const measures: [string, (w: Window['summary']) => string][] = [
    ['平均和值', s => mean(s.averageSum)],
    ['和值范围', s => s.minSum + '–' + s.maxSum],
    ['平均跨度', s => mean(s.averageSpan)],
    ['奇 ∶ 偶', s => s.odd + '∶' + s.even],
    ['小 ∶ 大', s => s.small + '∶' + s.large],
    ['三区比', s => s.zones.join('∶')],
    ['有连号', s => s.consecutiveDraws + ' 期'],
    ['有重号', s => s.comparableDraws ? s.repeatDraws + ' / ' + s.comparableDraws + ' 对' : '无可比期对'],
  ]
  return <>
    <table>
      <thead><tr><th>红球</th>{samples.map(s => <th key={s.label}>{s.label}</th>)}</tr></thead>
      <tbody>{measures.map(([name, read]) => <tr key={name}>
        <th scope="row">{name}</th>{samples.map(s => <td key={s.label}>{read(s.summary)}</td>)}
      </tr>)}</tbody>
    </table>
    <p>奇偶、大小和三区按红球总数统计。小号为 01–16，三区为 01–11、12–22、23–33。重号只比较各段内连续且已核实的相邻期。</p>
  </>
}

export function PeriodComparisonCard({ label, comparison }: { label: string; comparison: PeriodComparison }) {
  const { recent, baseline, adjacent, boundaryGap, color, shape } = comparison
  return <article className="chat-turn" data-testid="period-comparison">
    <div className="chat-user">{label}</div>
    <div className="chat-reply period-comparison">
      <div className="chat-meta"><ArrowLeftRight size={14} aria-hidden />本机对比 · 不计次数</div>
      <div className="period-heading">
        <Sample data={baseline} />
        <Sample data={recent} />
      </div>
      <p>{adjacent ? '两段不重叠，前段取紧接在近期之前的记录。' : baseline.label + '包含' + recent.label + '。'}
        {boundaryGap && <strong>两段交界处有断档。</strong>}</p>
      {shape && <Shape {...comparison} />}
      {(!shape || color) && <>
        {color !== 'blue' && <Change comparison={comparison} color="red" />}
        {color !== 'red' && <Change comparison={comparison} color="blue" />}
        <p>出现率按每段已核实期数计算，变化为{recent.label}减{baseline.label}。</p>
      </>}
      {!shape && <details><summary>对比红球和值与分布</summary><Shape {...comparison} /></details>}
      <p>只反映样本差异，不能预测下期开奖。</p>
    </div>
  </article>
}
