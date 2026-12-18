import { useRef } from 'react'
import { X } from 'lucide-react'
import { budgetWarning, modes, preview, yuan, type AgentMode, type Spending } from './agentBudget'
import './agentBudget.css'

type Props = {
  spending: Spending
  mode: AgentMode
  change: (mode: AgentMode) => void
  stop: () => void
  busy: boolean
}

export function AgentBudgetDetails({ spending: s, mode, change, stop, busy }: Props) {
  const ref = useRef<HTMLDialogElement>(null)
  const warning = budgetWarning(s)
  return <>
    <select aria-label="回答模式" className="agent-mode" value={mode} disabled={busy}
      onChange={event => change(event.currentTarget.value as AgentMode)}>
      {Object.entries(modes).map(([value, option]) =>
        <option key={value} value={value}>{option.label}</option>)}
    </select>
    <button className="agent-details" type="button" aria-haspopup="dialog" onClick={() => ref.current?.showModal()}>
      预算详情
    </button>
    {busy && <button className="agent-stop" type="button" onClick={stop}>停止等待</button>}
    {warning && <div className="agent-warning" role="status">{warning}</div>}
    <dialog className="agent-budget" aria-label="DeepSeek 预算详情" ref={ref}
      onCancel={event => event.stopPropagation()}>
      <div className="dialog-header">
        <h2>DeepSeek 预算详情</h2>
        <button type="button" aria-label="关闭预算详情" onClick={() => ref.current?.close()}><X size={18} /></button>
      </div>
      <div className="agent-budget-body">
        {([
          ['今日', s.day_attempts, s.day_limit, s.day_remaining, s.day_estimated, s.day_held],
          ['本月', s.month_attempts, s.month_limit, s.month_remaining, s.month_estimated, s.month_held],
        ] as const).map(([label, attempts, limit, remaining, estimated, held]) =>
          <section key={label}>
            <h3>{label} · {attempts} 次请求</h3>
            <strong>剩余 {yuan(remaining)}</strong>
            <progress aria-label={label + '已用及冻结'} value={limit - remaining} max={limit || 1} />
            <p>上限 {yuan(limit)} · 预估已用 {yuan(estimated)} · 冻结 {yuan(held)}</p>
          </section>
        )}
        {warning && <p className="agent-warning">{warning}</p>}
        <p>按北京时间每日、每月重置。任一预算不足时暂停外发，本机统计和选号仍可用。</p>
        {!!s.legacy_attempts && <p>旧版共 {s.legacy_attempts} 次，预估已用 {yuan(s.legacy_estimated)}。
          旧记录无日期，单独统计。待核实的 {yuan(s.legacy_held)} 已计入日、月冻结。</p>}
        <p>快速适合简短问题，智能可处理更长的提问和回复。深度分析会开启思考，可能需要更长时间。</p>
        <p>普通提问 · {preview(mode)}{mode !== 'quick' && '涉及本机工具时最多请求 2 次，发送前单独确认。'}
          外发前按最高费率预留，有用量后按用量估算，实际费用以 DeepSeek 账单为准。</p>
        <p>失败或超时也可能计费。未核实费用会继续冻结，不自动重试。</p>
      </div>
    </dialog>
  </>
}
