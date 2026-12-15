import { useState } from 'react'
import { RefreshCw } from 'lucide-react'
import type { ReadonlyDataset } from '../data/draws'
import { AnalysisArchive } from './AnalysisArchive'
import { live } from '../trialModes'
import { LiveUpdate } from './LiveUpdate'

export function HistoryOnly({ data, retry }: { data: ReadonlyDataset; retry: () => void }) {
  const { next } = data
  const [archive, setArchive] = useState(false)
  const guest = import.meta.env.MODE === 'guest'
  const source = !guest && data.source === 'sample' ? '演示模式' : '历史快照'
  return <main className="shell history-only">
    <header className="flex items-center justify-between">
      <div className="brand flex items-center"><img src="/shicai.svg" alt="" />拾彩</div>
      <span className="draw-source">{source} · 版本 {data.generation}</span>
    </header>
    {live && <LiveUpdate data={data} />}
    <section className="surface" aria-label="只读历史">
      <div className="flex items-center justify-between">
        <h1>双色球开奖历史</h1>
        <button className="secondary" type="button" onClick={retry}>
          <RefreshCw size={15} />重新读取
        </button>
      </div>
      <p role="status">
        {next ? <>已读取第 {next.code} 期安排。暂无历史数据，无法开启走势选号。</> :
          '暂无历史数据和可确认的当期安排。'}
      </p>
      <button className="secondary w-full" onClick={() => setArchive(true)}>分析记录</button>
      {guest ? <a className="secondary w-full mt-3" href="/readonly.html" target="_blank" rel="noopener">本机号码单</a> :
        !live && <a className="secondary w-full mt-3" href="/">用演示数据体验走势选号</a>}
    </section>
    <footer>{guest || live ? '号码单仅供个人记录，开奖结果以官方公告为准' : '演示数据仅供体验，开奖结果以官方公告为准'}</footer>
    {archive && <AnalysisArchive data={data} close={() => setArchive(false)} />}
  </main>
}
