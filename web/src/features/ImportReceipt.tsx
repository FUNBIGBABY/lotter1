import { useMemo, useState } from 'react'
import { CheckCircle2, RefreshCw } from 'lucide-react'
import { importRows, type Approved, type ImportStatus, type Receipt } from '../data/importSession'
import { digits } from '../domain/chart'
import { pointLabel } from '../domain/marks'
import { describe } from './SyncNotice'
import { personal, profileLabel } from '../trialModes'

const reasons: Record<ImportStatus, string> = {
  imported: '已导入',
  duplicate: '已处理过相同记录，跳过重复项',
  conflict: '与' + profileLabel + '记录或上次导入的内容冲突，未覆盖',
  closed: '原期已截止，未补录',
  unknown_issue: '期次待核实，未导入',
  invalid: '分析范围或标记无效，未导入',
}
const draftModes = { primary: '草稿', replace: '替换' + profileLabel + '草稿', copy: '草稿副本' }
const pageSize = 12

function label(row: ReturnType<typeof importRows>[number]) {
  switch (row.kind) {
    case 'pick': return ['选号 · ' + row.item.issue + ' 期',
      '红 ' + row.item.reds.map(digits).join(' ') + ' · 蓝 ' + digits(row.item.blue)]
    case 'draft': return [draftModes[row.item.mode] + ' · ' + row.item.issue + ' 期', describe(row.item.value, '')]
    case 'favorite': return ['常用号码', describe(row.item.value, '')]
    case 'mark': {
      const mark = row.item
      return [(mark.kind === 'circle' ? '圈号' : '连线') + ' · ' + row.issue + ' 期',
        pointLabel(mark.a, row.issue) + (mark.kind === 'line' ? ' → ' + pointLabel(mark.b, row.issue) : '')]
    }
  }
}

export function ImportReceipt({ input, result, importOnly, preview }: {
  input: Approved; result?: Receipt; importOnly?: boolean; preview?: boolean
}) {
  const [limit, setLimit] = useState(pageSize)
  const [skippedOnly, setSkippedOnly] = useState(false)
  const rows = useMemo(() => importRows(input).map((row, i) => ({ row, status: result?.items[i].status })), [input, result])
  const shown = skippedOnly ? rows.filter(r => r.status !== 'imported') : rows
  const copy = input.drafts[0]?.mode === 'copy' && result?.items[input.picks.length].status === 'imported'
  return <>
    {result ? <div className="import-summary" role="status">
      <CheckCircle2 size={21} />
      <strong>已导入 {result.imported} 项</strong>
      {!!result.skipped && <span>未新增 {result.skipped} 项</span>}
    </div> : !preview && <div className="import-summary"><RefreshCw size={18} /><strong>等待确认 {rows.length} 项记录</strong></div>}
    {result?.replayed && <p>已取回上次的导入结果。没有重复写入，之后删除的记录也不会恢复。</p>}
    {copy && !importOnly && <p>可在「{personal ? '数据迁移' : '我的账号'}」的「导入的草稿」中查看副本。</p>}
    {result && <p>本机原件已保留。{personal ? '切到个人号码单可查看导入结果。' :
      importOnly ? '开放写入后可在账号模式查看。' : '切到账号模式可查看同步结果。'}</p>}
    {!!result?.skipped && result.imported > 0 && <label className="import-filter">
      <input type="checkbox" checked={skippedOnly} onChange={e => {
        setSkippedOnly(e.target.checked)
        setLimit(pageSize)
      }} />只看未新增的记录
    </label>}
    <ul className="import-rows">
      {shown.slice(0, limit).map(({ row, status }) => {
        const [name, detail] = label(row)
        return <li key={row.kind + row.item.id} data-testid={status && 'import-item'} data-kind={row.kind} data-status={status}>
          <strong>{name}</strong>
          {status && <span>{row.kind === 'mark' && status === 'closed' ? '该期尚未开放，未导入' : reasons[status]}</span>}
          <small>{detail}</small>
        </li>
      })}
    </ul>
    {limit < shown.length && <button className="secondary import-more" onClick={() => setLimit(limit + pageSize)}>
      查看更多（{limit} / {shown.length}）
    </button>}
  </>
}
