import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChartNoAxesColumn, ChevronRight, X } from 'lucide-react'
import { digits } from '../domain/chart'
import type { Draw } from '../domain/draw'
import type { TrendQuery } from '../domain/trendQuery'
import { historyMatches, trendStats, type HistoryMatches, type TrendStats } from '../domain/trendStats'
import { ballInfo, bounds, extremes, matchInfo, trendAnswer } from '../domain/trendSummary'
import { Numbers } from './Numbers'
import './trendExplorer.css'

type Props = { query: TrendQuery; history: readonly Draw[]; all: readonly Draw[] }

function Sample({ rows, stats }: { rows: readonly Draw[]; stats: TrendStats }) {
  const warning = bounds(stats)
  return <div className="trend-sample">
    样本 {rows[0].code}{rows.length > 1 && ' – ' + rows.at(-1)!.code} · 已核实 {stats.verified} 期
    {warning && <strong>{warning}。遗漏与重号只计算连续期。</strong>}
  </div>
}

export function LocalTrendCard({ label, ...props }: Props & { label: string }) {
  const [open, setOpen] = useState(false)
  const { query } = props
  const { rows, ticket, source } = query
  const stats = useMemo(() => trendStats(rows), [rows])
  const answer = useMemo(() => stats ? trendAnswer(query, stats) : '期次顺序或范围无效，请核对开奖历史。', [query, stats])
  const pick = ticket ?? (query.kind === 'draws' && stats?.draws[0])
  return <article className="chat-turn">
    <div className="chat-user">{label}</div>
    <div className="trend-local">
      <div className="chat-meta"><ChartNoAxesColumn size={15} />本机统计 · 不计次数{source && ' · ' + source}</div>
      {stats && <Sample rows={rows} stats={stats} />}
      {pick && <Numbers pick={pick} />}
      <p className="trend-answer">{answer}</p>
      {stats && <button type="button" onClick={() => setOpen(true)}>查看明细<ChevronRight size={15} /></button>}
    </div>
    {open && <Explorer {...props} close={() => setOpen(false)} />}
  </article>
}

function HeatMap({ stats, query }: { stats: TrendStats; query: TrendQuery }) {
  const [color, setColor] = useState(query.color ?? 'red')
  const [selected, select] = useState(query.ball?.number)
  const [missing, setMissing] = useState(query.kind === 'omission')
  const red = color === 'red'
  const balls = red ? stats.reds : stats.blues
  const heat = red ? stats.redHeat : stats.blueHeat
  const values = balls.map(ball => missing ? ball.omission : ball.count)
  const high = Math.max(1, ...values.map(n => n ?? 0))
  return <>
    <div className="trend-tools">
      <div>{(['red', 'blue'] as const).map(c =>
        <button key={c} aria-pressed={color === c} onClick={() => { setColor(c); select(undefined) }}>
          {c === 'red' ? '红球' : '蓝球'}
        </button>)}</div>
      <div>
        <button aria-pressed={!missing} onClick={() => setMissing(false)}>出现次数</button>
        <button aria-pressed={missing} onClick={() => setMissing(true)}>当前遗漏</button>
      </div>
    </div>
    <div className={'trend-grid ' + color}>
      {balls.map((ball, i) => {
        const value = values[i]
        const label = value == null ? '未知' : (missing && !ball.exact ? '≥' : '') + value
        return <button key={ball.number} aria-pressed={selected === ball.number}
          aria-label={`${red ? '红球' : '蓝球'} ${digits(ball.number)} ${missing ? '遗漏' : '开出'} ${label}${missing ? ' 期' : ' 次'}`}
          onClick={() => select(ball.number)}>
          <i style={{ opacity: (value ?? 0) / high * 0.3 }} />
          <b>{digits(ball.number)}</b>{label}
        </button>
      })}
    </div>
    <p className="trend-note" aria-live="polite">{selected ? ballInfo(color, balls[selected - 1]) :
      extremes(red ? '红球' : '蓝球', balls, heat)}</p>
    <p>点号码查看详情。颜色越深，{missing ? '遗漏期数' : '开出次数'}越多。冷热只比较同色号码在范围内开出的次数。</p>
    <p>遗漏从范围末期向前数到上次开出。遇到范围起点、未核实开奖或断档就停，≥ 表示只能确认下限，末期未核实则未知。</p>
  </>
}

function Ratio({ name, labels, values }: { name: string; labels: string[]; values: number[] }) {
  return <div className="trend-ratio">
    <strong>{name}</strong><span>{values.join('∶')}</span>
    <div aria-hidden="true">{values.map((value, i) => <i key={i} style={{ flex: value }} />)}</div>
    <small>{labels.map((label, i) => <span key={label}>{label} · {values[i]}</span>)}</small>
  </div>
}

function Distribution({ stats, rows }: { stats: TrendStats; rows: readonly Draw[] }) {
  const s = stats.summary!
  const sums = new Map(stats.draws.map(row => [row.code, row.sum]))
  return <>
    <div className="trend-sums">
      <strong>红球和值</strong><span>{s.minSum}–{s.maxSum}，平均 {s.averageSum.toFixed(2)}</span>
      <div aria-hidden="true">{rows.map(row => <i key={row.code} title={row.code + ' · ' + (sums.get(row.code) ?? '无数据')}
        style={{ height: ((sums.get(row.code) ?? 0) / s.maxSum * 100) + '%' }} />)}</div>
      <small>按期从早到晚排列，未核实的期次留空。具体数值见「逐期开奖」。</small>
    </div>
    <Ratio name="奇偶比" labels={['奇数', '偶数']} values={[s.odd, s.even]} />
    <Ratio name="小大比" labels={['小 01–16', '大 17–33']} values={[s.small, s.large]} />
    <Ratio name="三区比" labels={['01–11', '12–22', '23–33']} values={s.zones} />
    <p>以上按 {stats.verified} 期共 {stats.verified * 6} 个红球统计。{s.consecutiveDraws} 期有连号（同期开出相邻红球）。
      {s.comparableDraws ? `${s.comparableDraws} 对可比较的相邻期中，${s.repeatDraws} 对有重号（连续两期开出相同红球）。` : '范围内没有可比较的相邻期。'}</p>
  </>
}

function DrawList({ rows, stats, matches }: { rows: readonly Draw[]; stats: TrendStats; matches?: HistoryMatches }) {
  const [limit, setLimit] = useState(10)
  const verified = new Map(stats.draws.map(row => [row.code, row]))
  const lookup = new Map(matches?.rows.map(item => [item.draw.code, item]))
  const ordered = matches
    ? [...matches.rows].sort((a, b) => b.hits - a.hits).map(item => item.draw)
    : [...rows].reverse()
  return <>
    {matches && <><p className="trend-note">{matchInfo(matches)}</p>
      <p>只比较同色号码，按重合球数从多到少排列，并列时近期在前。亮色为重合球。</p></>}
    <ol className="trend-list">{ordered.slice(0, limit).map(({ code, date }) => {
      const draw = verified.get(code)
      const match = lookup.get(code)
      return <li key={code}>
        <div><strong>第 {code} 期</strong><span>{date}</span></div>
        {!draw ? <p>暂无已核实的开奖</p> : <>
          <Numbers pick={draw} hits={match} />
          {match ? <p>重合 {match.hits} 球 · {match.reds.length} 红、{Number(match.blue)} 蓝</p> :
            <p>和值 {draw.sum} · 奇偶 {draw.odd}∶{draw.even} · 小大 {draw.small}∶{draw.large} · 三区 {draw.zones.join('∶')}<br />
              连号 {draw.consecutive.map(digits).join('、') || '无'} · 重号 {draw.repeat === null ? '不可比' : draw.repeat.map(digits).join('、') || '无'}</p>}
        </>}
      </li>
    })}</ol>
    {limit < ordered.length && <button className="trend-more" onClick={() => setLimit(limit + 10)}>
      查看更多（已显示 {limit} / {ordered.length} 期）
    </button>}
  </>
}

const tabs = { heat: '冷热遗漏', shape: '号码分布', draws: '逐期开奖', overlap: '历史重合' }
function Explorer({ query, history, all, close }: Props & { close: () => void }) {
  const { ticket, kind } = query
  const dialog = useRef<HTMLDialogElement>(null)
  const [tab, setTab] = useState<keyof typeof tabs>(
    kind === 'shape' || kind === 'draws' || kind === 'overlap' ? kind : 'heat')
  const [rows, setRows] = useState(query.rows)
  const stats = useMemo(() => trendStats(rows), [rows])
  const matches = useMemo(() => ticket && stats && historyMatches(stats, ticket), [ticket, stats])
  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  const start = rows[0].code, end = rows.at(-1)!.code
  const first = all.findIndex(row => row.code === start)
  const last = all.findIndex(row => row.code === end)
  const ranges = [10, 20, 30, 50].filter(n => n < all.length)
  ranges.push(Math.min(100, all.length))
  return <dialog ref={dialog} className="trend-explorer" aria-label="走势统计与历史查询"
    onCancel={event => { event.preventDefault(); event.stopPropagation(); close() }}
    onClick={event => { if (event.target === dialog.current) close() }}>
    <div className="dialog-header">
      <h2>走势统计与历史查询</h2>
      <button className="icon-button" aria-label="关闭统计" onClick={close}><X size={19} /></button>
    </div>
    <div className="trend-body">
      <div className="trend-ranges">
        <button aria-pressed={rows === history} onClick={() => setRows(history)}>当前范围</button>
        {ranges.map(n => <button key={n} aria-pressed={rows !== history && rows.length === n && last === all.length - 1}
          onClick={() => setRows(all.slice(-n))}>近 {n} 期</button>)}
      </div>
      <div className="trend-range">
        <select aria-label="起始期" value={first} onChange={e => setRows(all.slice(Number(e.target.value), last + 1))}>
          {all.map((row, i) => <option key={row.code} value={i} disabled={i > last || i <= last - 100}>{row.code}</option>)}
        </select>至
        <select aria-label="结束期" value={last} onChange={e => setRows(all.slice(first, Number(e.target.value) + 1))}>
          {all.map((row, i) => <option key={row.code} value={i} disabled={i < first || i >= first + 100}>{row.code}</option>)}
        </select>
        <span>已核实 {stats?.verified ?? 0} / {rows.length} 期</span>
      </div>
      {stats && bounds(stats) && <p>{bounds(stats)}。遗漏与重号只计算连续期。</p>}
      <div className="trend-tabs">
        {(Object.keys(tabs) as (keyof typeof tabs)[]).map(key => (key !== 'overlap' || ticket) &&
          <button key={key} aria-pressed={tab === key} onClick={() => setTab(key)}>{tabs[key]}</button>)}
      </div>
      {!stats ? <p>请核对期次顺序和范围。</p> : tab === 'draws' ? <DrawList key={start + '-' + end} rows={rows} stats={stats} />
        : !stats.verified ? <p>所选范围没有可用的已核实开奖，请调整范围。</p>
        : tab === 'heat' ? <HeatMap stats={stats} query={query} />
        : tab === 'shape' ? <Distribution stats={stats} rows={rows} />
        : ticket && matches && <>
          <strong>{query.source}</strong><div><Numbers pick={ticket} /></div>
          <DrawList key={start + '-' + end} rows={rows} stats={stats} matches={matches} />
        </>}
      <p className="trend-foot">仅统计已加载的样本，不改变走势图范围。历史数据不能预测未来开奖。</p>
    </div>
  </dialog>
}
