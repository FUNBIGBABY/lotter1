import { useLayoutEffect, useRef, useState } from 'react'
import { ListChecks } from 'lucide-react'
import { canRepairPlan, preview, type AgentMode, type Spending } from './agentBudget'

type Props = {
  message: string
  mode: AgentMode
  spending?: Spending | null
  localAvailable: boolean
  onCancel: () => void
  onConfirm: (repair: boolean) => void
}

export function PlanConsent({ message, mode, spending, localAvailable, onCancel, onConfirm }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [repair, setRepair] = useState(false)
  const allowed = canRepairPlan(mode, spending)
  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  return <dialog className="provider-consent" ref={dialog} aria-labelledby="plan-title"
    onCancel={event => { event.preventDefault(); onCancel() }}>
    <div className="dialog-header">
      <h2 id="plan-title">确认 AI 理解条件</h2>
      <ListChecks size={19} aria-hidden />
    </div>
    <div id="provider-details">
      <strong>第 1 步 · 整理新选号的要求</strong>
      <p className="provider-question">{message}</p>
      <p>拾彩会从本次原话整理能确定的要求，随原话一起交给 DeepSeek。不附带聊天记录、试选、偏好、号码单或开奖数据。请先移除隐私信息。</p>
      <p>第 2 步会列出本机执行计划、条件和原话。如仍有疑问，会停下并尽量指出未核实的原话。你确认后，再由本机免费生成 1 至 5 注。</p>
      {localAvailable && <p className="provider-rules">本机也能识别这段要求。可取消后点发送键，免费预览条件。</p>}
      {mode !== 'quick' && <label className="provider-direct">
        <input type="checkbox" data-testid="plan-repair" checked={repair} disabled={!allowed}
          onChange={event => setRepair(event.target.checked)} />
        <span>允许自动纠错一次（仅本次，另计费）{!allowed && ' · 剩余预算不足两次预留'}</span>
      </label>}
      <p className="provider-cost" aria-live="polite"><strong>{preview(mode, repair)}</strong><br />
        {repair ? '需要纠错时，会带上原话和本机核对提示再发一次。能定位时只修正出错项，必要时重新整理整份方案，再核对全部条件。' : '不会自动重试。'}
        无法理解或超时也可能计费。本次理解不写入会话。</p>
    </div>
    <div className="provider-actions">
      <button type="button" className="secondary" onClick={onCancel}>取消</button>
      <button type="button" className="primary" data-testid="plan-confirm" disabled={repair && !allowed}
        onClick={() => onConfirm(repair)}>确认理解条件</button>
    </div>
  </dialog>
}
