import { useLayoutEffect, useRef } from 'react'
import { ListChecks } from 'lucide-react'
import { preview, type AgentMode } from './agentBudget'

type Props = {
  message: string
  mode: AgentMode
  localAvailable: boolean
  onCancel: () => void
  onConfirm: () => void
}

export function PlanConsent({ message, mode, localAvailable, onCancel, onConfirm }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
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
      <p>只把这段话交给 DeepSeek，不附带聊天记录、试选、偏好、号码单或开奖数据。请先移除隐私信息。</p>
      <p>第 2 步会逐条列出条件和原话。你核对后，再由本机免费生成 1 至 5 注。</p>
      {localAvailable && <p className="provider-rules">本机也能识别这段要求。可取消后点发送键，免费预览条件。</p>}
      <p className="provider-cost"><strong>{preview(mode)}</strong><br />
        无法理解或超时也可能计费，不会自动重试。本次理解不写入会话。</p>
    </div>
    <div className="provider-actions">
      <button type="button" className="secondary" onClick={onCancel}>取消</button>
      <button type="button" className="primary" data-testid="plan-confirm" onClick={onConfirm}>确认理解条件</button>
    </div>
  </dialog>
}
