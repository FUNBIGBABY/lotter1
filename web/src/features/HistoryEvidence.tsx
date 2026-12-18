import { useMemo, useState, type ReactNode } from 'react'
import type { components } from '../data/api.generated'
import { digits, type Color } from '../domain/chart'
import { hasResult, type Draw } from '../domain/draw'
import type { HistoryRequest } from '../domain/historyQuery'
import { checkHistoryResult, colors, metrics, gap } from '../domain/historyCheck'
import { Numbers } from './Numbers'
import './historyEvidence.css'

type HistoryResult = components['schemas']['HistoryResult']
type Query = HistoryResult['query']
type Sample = HistoryResult['recent']

function scope(query: Query) {
  return colors[query.color] + (query.number ? ' ' + digits(query.number) : '') + ' · ' + metrics[query.metric]
}

function range(from: string, to: string) {
  return from === to ? '第 ' + from + ' 期' : from + ' – ' + to
}

export function HistoryPreview({ request, mode }: { request: HistoryRequest; mode: 'quick' | 'smart' | 'deep' }) {
  const { rows, baseline, query } = request
  const sample = (list: readonly Draw[]) => range(list[0].code, list.at(-1)!.code) +
    ' · 已核实 ' + list.filter(row => row.resultState === 'verified' && hasResult(row)).length + ' / ' + list.length + ' 期'
  return <div className="provider-tools" data-testid="history-preview">
    <strong>{baseline ? '两段比较' : '历史查询'} · {scope(query)}</strong>
    {baseline && <div>基准 · {sample(baseline)}</div>}
    <div>{baseline && '近期 · '}{sample(rows)}</div>
    <p>首次仅发送问题原文和上方授权的查询范围、指标。{mode === 'quick' ? '查询结果只在本机展示，不再发送。' :
      '如需解读，第二次请求会重发以上内容，并附上' + (query.metric === 'draws'
        ? '所选 ' + rows.length + ' 期的期号与逐期开奖号码。' : '本次统计汇总，不发送逐期开奖号码。')}</p>
  </div>
}

function SampleInfo({ data, label, metric }: { data: Sample; label: string; metric: Query['metric'] }) {
  return <div>
    <b>{label}</b> · {range(data.from_issue, data.to_issue)}
    <div>已核实 {data.verified} / {data.verified + data.skipped} 期
      {!!data.skipped && <strong> · 跳过 {data.skipped} 期</strong>}
      {!!data.gaps && <strong> · {data.gaps} 处断档</strong>}
    </div>
    {(metric === 'omission' || metric === 'overview') && <div>末尾连续核实 {data.suffix} 期</div>}
  </div>
}

function EvidenceDetails({ label, children }: { label: string; children: () => ReactNode }) {
  const [open, setOpen] = useState(false)
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{label}</summary>
    {open && children()}
  </details>
}

const percent = (n: number) => Number(n.toFixed(2)) + '%'
const rate = (n: number, w: Sample) => n + ' / ' + w.verified + '（' + percent(100 * n / w.verified) + '）'
const change = (n: number) => n ? (n > 0 ? '上升 ' : '下降 ') + Number(Math.abs(n).toFixed(2)) + ' 个百分点' : '持平'
const groupLabel = (balls: string[]) => balls.length > 6
  ? balls.slice(0, 6).join('、') + ' 等 ' + balls.length + ' 个号码' : balls.join('、')

function Frequency({ result, color }: { result: HistoryResult; color: Color }) {
  const { query, recent, baseline } = result
  const key = `${color}_counts` as const
  const rows = recent[key].map((n, i) => {
    const old = baseline?.[key][i] ?? 0
    // Compare exact cross products before rounding so ties stay tied.
    const value = baseline ? 100 * (n * baseline.verified - old * recent.verified) / (recent.verified * baseline.verified) : n
    return { ball: digits(i + 1), n, old, value }
  })
  if (query.number) {
    const { n, old, value } = rows[query.number - 1]
    return <div>{baseline && <>{rate(old, baseline)} → </>}{rate(n, recent)}
      {baseline && <strong> · {change(value)}</strong>}</div>
  }
  rows.sort((a, b) => b.value - a.value)
  function extreme(high: boolean) {
    const { n, value } = high ? rows[0] : rows.at(-1)!
    const group = rows.filter(r => r.value === value)
    return <div>
      {groupLabel(group.map(r => r.ball))}{group.length > 1 ? ' 并列' : ' '}
      {baseline ? (high ? '升幅最大' : '降幅最大') : (high ? '最多' : '最少')}
      <strong> · {baseline ? change(value) : rate(n, recent)}</strong>
    </div>
  }
  return <>
    {rows[0].value === rows.at(-1)!.value ?
      <div>{baseline ? '各号码出现率均持平' : '各号码均为 ' + rate(rows[0].n, recent)}</div> :
      <>{extreme(true)}{extreme(false)}</>}
    <EvidenceDetails label={'查看全部' + colors[color] + (baseline ? '变化' : '次数')}>{() =>
      <table>
        <thead><tr><th>号码</th>{baseline && <th>基准</th>}<th>{baseline ? '近期' : '次数'}</th>
          <th>{baseline ? '百分点' : '出现率'}</th></tr></thead>
        <tbody>{rows.map(({ ball, n, old, value }) => <tr key={ball}>
          <th scope="row">{ball}</th>{baseline && <td>{old} / {baseline.verified}</td>}
          <td>{n} / {recent.verified}</td>
          <td>{baseline ? (value > 0 ? '+' : '') + Number(value.toFixed(2)) : percent(100 * n / recent.verified)}</td>
        </tr>)}</tbody>
      </table>}
    </EvidenceDetails>
  </>
}

function Omission({ data, color, number }: { data: Sample; color: Color; number: number | null }) {
  if (!data.suffix) return <>末期未核实，遗漏未知</>
  const values = data[`${color}_omissions`] as number[]
  const n = number ? values[number - 1] : Math.max(...values)
  const group = values.flatMap((x, i) => x === n ? [digits(i + 1)] : [])
  const rank = number ? '' : group.length > 1 ? '并列最长' : '最长'
  return <>{!number && groupLabel(group) + ' '}遗漏{n === data.suffix ? '至少' : rank} {n} 期</>
}

function OmissionDetails({ result, color }: { result: HistoryResult; color: Color }) {
  const { recent, baseline } = result
  const key = `${color}_omissions` as const
  function loss(w: Sample, index: number) {
    const n = w[key][index]
    return n === null ? '未知' : (n === w.suffix ? '至少 ' : '') + n + ' 期'
  }
  return <EvidenceDetails label={'查看全部' + colors[color] + '遗漏'}>{() =>
    <table>
      <thead><tr><th>号码</th>{baseline && <th>基准</th>}<th>{baseline ? '近期' : '遗漏'}</th></tr></thead>
      <tbody>{recent[key].map((_, i) => <tr key={i}>
        <th scope="row">{digits(i + 1)}</th>{baseline && <td>{loss(baseline, i)}</td>}<td>{loss(recent, i)}</td>
      </tr>)}</tbody>
    </table>}
  </EvidenceDetails>
}

function Focus({ result, color }: { result: HistoryResult; color: Color }) {
  const { query: { number, metric }, recent, baseline } = result
  const repeat = (data: Sample) => data.comparable
    ? '有重号 ' + data[`${color}_repeat`] + ' / ' + data.comparable + ' 对' : '无可比期对'
  return <section className={'history-focus ' + color}>
    <b>{colors[color]}{number && ' ' + digits(number)}</b>
    {(metric === 'frequency' || metric === 'overview') && <Frequency result={result} color={color} />}
    {(metric === 'omission' || metric === 'overview') && <>
      {baseline && <div>基准 · <Omission data={baseline} color={color} number={number} /></div>}
      <div>{baseline && '近期 · '}<Omission data={recent} color={color} number={number} /></div>
      {!number && !!(recent.suffix || baseline?.suffix) && <OmissionDetails result={result} color={color} />}
    </>}
    {(metric === 'repeat' || metric === 'overview') && <>
      {baseline && <div>基准 · {repeat(baseline)}</div>}
      <div>{baseline && '近期 · '}{repeat(recent)}</div>
    </>}
  </section>
}

function DrawEvidence({ rows, label }: { rows: readonly Draw[]; label: string }) {
  return <EvidenceDetails label={'查看逐期开奖 · ' + label + ' ' + rows.length + ' 期'}>{() =>
    <ol className="history-draws">{[...rows].reverse().map((row, i) => {
      const older = rows[rows.length - i - 2]
      return <li key={row.code}>
        <div>{row.code} · {row.date}{older && gap(older.code, row) && <strong> · 此前断档</strong>}</div>
        {row.resultState === 'verified' && hasResult(row) ? <Numbers pick={row} /> : '未核实，已跳过'}
      </li>
    })}</ol>}
  </EvidenceDetails>
}

type Props = { result: HistoryResult; outdated?: boolean; rows?: readonly Draw[]; baseline?: readonly Draw[] }

export function HistoryEvidence({ result, outdated, rows, baseline }: Props) {
  const { query, recent, baseline: base, boundary_gap, requests, fallback } = result
  const { metric, color } = query
  const matching = useMemo(() => !outdated && rows && checkHistoryResult(result, { query, rows, baseline }),
    [outdated, result, query, rows, baseline])
  return <section className="history-evidence" data-testid="history-evidence">
    <div className="history-progress">
      {base ? '两段比较' : '历史查询'} · {metrics[metric]} · DeepSeek 请求 {requests} 次
    </div>
    {fallback && <p>{requests === 2 ? '未能核实模型解读，仅展示本机统计。' : '本次仅展示本机统计。'}</p>}
    {outdated && <p className="history-warning">开奖版本已变化，仅展示原答复。</p>}
    <div className="history-samples">
      {base && <SampleInfo label="基准" data={base} metric={metric} />}
      <SampleInfo label={base ? '近期' : '样本'} data={recent} metric={metric} />
    </div>
    {base && <p>{base.to_issue === recent.to_issue ? '基准包含近期。' : '两段不重叠。'}
      {boundary_gap && <strong>两段交界处有断档。</strong>}</p>}
    {metric === 'draws' ? <ol className="history-draws">
      {[...recent.draws].reverse().map(d => <li key={d.code}><div>第 {d.code} 期</div><Numbers pick={d} /></li>)}
    </ol> : <>
      {color !== 'blue' && <Focus result={result} color="red" />}
      {color !== 'red' && <Focus result={result} color="blue" />}
      <p>{(metric === 'frequency' || metric === 'overview') && (base
        ? '各段按已核实期数计算出现率，变化为近期减基准。' : '出现率按已核实期数计算。')}
        {(metric === 'omission' || metric === 'overview') && '遗漏从末期倒数，遇到断档、未核实或范围起点就停。'}
        {(metric === 'repeat' || metric === 'overview') && '重号只比较段内连续且已核实的相邻期。'}</p>
      {matching && rows ? <>
        {baseline && <DrawEvidence rows={baseline} label="基准" />}
        <DrawEvidence rows={rows} label={base ? '近期' : '样本'} />
      </> : !outdated && <p>本机缺少一致的开奖记录，仅展示原统计。</p>}
    </>}
  </section>
}
