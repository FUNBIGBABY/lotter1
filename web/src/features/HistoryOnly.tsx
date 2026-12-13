import { RefreshCw } from 'lucide-react'
import type { ReadonlyDataset } from '../data/draws'
import { hasResult } from '../domain/draw'
import { Numbers } from './Numbers'

export function HistoryOnly({ data, retry }: { data: ReadonlyDataset; retry: () => void }) {
  const { history, next, latest } = data
  const source = data.source === 'sample' ? '样本联调' : '快照联调'
  return <main className="shell history-only">
    <header className="flex items-center justify-between">
      <div className="brand flex items-center"><img src="/shicai.svg" alt="" />拾彩</div>
      <span className="draw-source">{source} · 版本 {data.generation} · 演示模式</span>
    </header>
    <section className="surface" aria-label="只读历史">
      <div className="flex items-center justify-between">
        <h1>双色球开奖历史</h1>
        <button className="secondary" type="button" onClick={retry}>
          <RefreshCw size={15} />重新读取
        </button>
      </div>
      <p role="status">
        {next ? <>已读取第 {next.code} 期安排。暂无历史数据，无法开启走势选号。</> :
          <>暂无可确认的当期安排。{history.length ? '仅展示历史记录。' : '暂无历史数据。'}</>}
      </p>
      {latest && hasResult(latest) && !history.some(d => d.code === latest.code) &&
        <div className="entry"><span>最近已核实<small>第 {latest.code} 期</small></span><Numbers pick={latest} /></div>}
      <ol>
        {[...history].reverse().map(draw => <li key={draw.code} className="entry">
          <span>
            <strong>{draw.code} 期</strong>
            <small>{draw.date}</small>
            {draw.gapBefore && <small>与前期不连续</small>}
          </span>
          {hasResult(draw) ? <Numbers pick={draw} /> :
            <span className="pending">{draw.resultState === 'review' ? '核验中' : '等待官方结果'}</span>}
        </li>)}
      </ol>
      <a className="secondary w-full mt-3" href="/">用演示数据体验走势选号</a>
    </section>
    <footer>演示数据仅供体验，开奖结果以官方公告为准</footer>
  </main>
}
