import { useLayoutEffect, useRef } from 'react'
import { LockKeyhole } from 'lucide-react'
import { constraints, prompts, type Instruction } from '../domain/assistantCommands'

type Props = {
  instruction: Instruction
  range: string
  withPreferences: boolean
  onConfirm: () => void
  onCancel: () => void
}

export const privacy = '不会向 DeepSeek 发送聊天原文、账号信息、对话历史或逐期开奖明细。'
export const cost = '本次调用会产生 API 费用，成功后扣 1 次试用额度。开奖随机，选号建议不能预测开奖结果。'
export const fields = '操作类型、汇总统计、生成序号和必要的选号条件'

export function DeepSeekConsent({ instruction, range, withPreferences, onConfirm, onCancel }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  const analysis = instruction.action === 'analyze'
  const rules = !analysis && constraints(instruction)

  return <dialog className="provider-consent" ref={dialog} aria-labelledby="provider-title"
    aria-describedby="provider-details" onCancel={event => { event.preventDefault(); onCancel() }}>
    <div className="dialog-header">
      <h2 id="provider-title">确认本次 DeepSeek 请求</h2>
      <LockKeyhole size={18} aria-hidden />
    </div>
    <div id="provider-details">
      <strong>{prompts[instruction.action]} · {range}</strong>
      <p>DeepSeek 将处理{analysis ? '操作类型和所选范围的汇总统计' : fields}。
        {withPreferences && '选号条件可能包含合并后的偏好号码。'}</p>
      {rules && <p className="provider-rules">本次指定的条件为{rules}。</p>}
      <p>{privacy}</p>
      <p className="provider-cost">{cost}</p>
    </div>
    <div className="provider-actions">
      <button type="button" className="secondary" onClick={onCancel}>取消</button>
      <button type="button" className="primary" onClick={onConfirm}>确认发送</button>
    </div>
  </dialog>
}
