import { ChevronDown } from 'lucide-react'
import { useMemo } from 'react'
import type { Draw } from '../domain/draw'
import { analysisFacts, boundedRows, type Bounds } from '../domain/liveAnalysis'
import './verifiedAnalysis.css'

type Props = {
  rows: readonly Draw[]
  bounds?: Bounds
  verified: number
  preview?: boolean
}

// Rebuild archived facts only from the same publication and inclusive range.
// Raw rows and derived tables stay in the browser.
export function VerifiedAnalysis({ rows, bounds, verified, preview }: Props) {
  const facts = useMemo(() => {
    const sample = bounds ? boundedRows(rows, bounds) : rows
    return sample && analysisFacts(sample)
  }, [rows, bounds])
  if (!facts || facts.verified !== verified) {
    return <p>原范围数据已变化，本次无法在本机复算。</p>
  }
  const { sums, spans, skipped, gaps, comparableDraws } = facts
  const indicators = [
    ['红球和值', sums.min + '–' + sums.max, '均值 ' + sums.mean.toFixed(1)],
    ['红球跨度', spans.min + '–' + spans.max, '均值 ' + spans.mean.toFixed(1)],
  ]
  return <>
    <details className="verified-analysis" data-testid={preview ? 'analysis-preview' : 'verified-analysis'}>
      <summary>本机核算 · 已核实 {verified} 期<ChevronDown size={15} /></summary>
      <div className="facts-totals">
        {indicators.map(([name, range, mean]) => <div key={name}>
          <span>{name}</span><strong>{range}</strong><span>{mean}</span>
        </div>)}
      </div>
      <dl>
        <div><dt>红球奇数 / 偶数</dt><dd>{facts.odd} / {facts.even}</dd></div>
        <div><dt>小号 / 大号</dt><dd>{facts.small} / {facts.large}</dd></div>
        <div><dt>一区 / 二区 / 三区</dt><dd>{facts.zones.join(' / ')}</dd></div>
        <div><dt>有连号的期数</dt><dd>{facts.consecutiveDraws} / {verified}</dd></div>
        <div><dt>有重号的相邻期对</dt><dd>{comparableDraws ? facts.repeatDraws + ' / ' + comparableDraws : '无可比期对'}</dd></div>
      </dl>
      <p>跨度取最大红球减最小红球。小号为 01–16，三区以 11、22 为分界。重号仅比较连续且已核实的两期。</p>
    </details>
    {(!!skipped || !!gaps || !comparableDraws) && <p className="facts-warning">
      {!!skipped && <>已跳过 {skipped} 期待核实记录。</>}{!!gaps && <>范围有 {gaps} 处断档。</>}
      {!comparableDraws && '缺少连续两期，无法判断重号。'}
    </p>}
  </>
}
