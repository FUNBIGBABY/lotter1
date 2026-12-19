import { useLayoutEffect, useRef, useState } from 'react'
import { ListChecks } from 'lucide-react'
import { constraints, type Instruction } from '../domain/assistantCommands'
import { repairFocus, type Interpretation } from '../domain/conditionPlan'
import { localSolveOnly } from '../domain/solveIntent'
import { SolvePreview } from './SolveEvidence'
import { preview, type AgentMode } from './agentBudget'

type Props = {
  instruction: Instruction
  focus?: readonly boolean[]
  range: string
  verified: number
  ordinary: boolean
  mode?: AgentMode
  onConfirm: (paid: boolean) => void
  onCancel: () => void
}

type Steps = NonNullable<Interpretation['steps']>
function Workflow({ steps, verified, count }: { steps: Steps; verified: number; count: number }) {
  const labels: Record<Steps[number], string> = {
    sample: '取样 ' + verified + ' 期',
    previous: '避开上期',
    frequency: '查红球频次',
    solve: '生成 ' + count + ' 注',
    verify: '逐项核验',
  }
  return <section className="plan-workflow" data-testid="plan-workflow">
    <strong>本机执行计划</strong>
    <ol>{steps.map(step => <li key={step} data-step={step}>{labels[step]}</li>)}</ol>
  </section>
}

// A local solve never inherits a paid shortcut, even after a paid explanation.
export function SolveConsent({ instruction, focus, range, verified, ordinary, mode, onConfirm, onCancel }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [explain, setExplain] = useState(false)
  const { solve, label } = instruction
  const locks = constraints(instruction)
  const interpretation = solve?.interpretation
  const local = !!interpretation || (instruction.localOnly ?? localSolveOnly(label))
  const canExplain = !local && !!mode && mode !== 'quick'
  const paid = explain && canExplain
  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  return <dialog className="provider-consent" ref={dialog} aria-labelledby="solve-title"
    onCancel={event => { event.preventDefault(); onCancel() }}>
    <div className="dialog-header">
      <h2 id="solve-title">确认选号条件</h2>
      <ListChecks size={19} aria-hidden />
    </div>
    <div id="provider-details">
      {interpretation && <strong>第 2 步 · 对照原话检查注数、范围和每条条件</strong>}
      <p className="provider-question">{label}</p>
      {interpretation && <p className="provider-rules">
        {interpretation.corrected ? '已请求 DeepSeek 2 次。已纠错，请重点核对' + repairFocus[interpretation.corrected] + '。'
          : '已请求 DeepSeek 1 次，请检查有无漏项或误解。'}
        {interpretation.periods == null ? '使用当前走势图范围。' : '使用最近 ' + interpretation.periods + ' 期已核实开奖。'}
        {!interpretation.corrected && '如需修改，请取消并编辑原话。'}</p>}
      {solve && interpretation?.steps && <Workflow steps={interpretation.steps} verified={verified} count={solve.spec.count} />}
      {solve && <SolvePreview {...solve} focus={focus} />}
      {locks && <p className="provider-rules">每注还会遵守图上的锁定和排除条件。{locks}。</p>}
      <p>统计范围 {range}，已核实 {verified} 期。不使用长期偏好或未锁定的试选。
        {ordinary ? '本机保存条件和结果，不存提问原文。' : '本次临时对话不存档。'}</p>
      {canExplain && <label className="provider-direct">
        <input type="checkbox" checked={explain} onChange={event => setExplain(event.target.checked)} />
        <span>请 DeepSeek 解读组合思路（付费）</span>
      </label>}
      {paid ? <p className="provider-cost">
        <strong>{preview(mode, true)}</strong><br />
        先在本机求解。找到完整方案后，向 DeepSeek 发送上方问题原文、注数和识别的条件。
        第二次请求还会带上本次候选号码及各条件的核验结果。不附加原对话、号码单或逐期开奖。
        请移除隐私信息。超时可能计费，不自动重试。
      </p> : <p className="provider-cost">仅在本机生成，免费。不向 DeepSeek 发送任何内容。
        {!local && mode === 'quick' && '如需额外解读，可切换智能或深度分析。'}</p>}
    </div>
    <div className="provider-actions">
      <button type="button" className="secondary" onClick={onCancel}>取消</button>
      <button type="button" className="primary" onClick={() => onConfirm(paid)}>
        {paid ? '确认发送并生成' : '本机生成'}
      </button>
    </div>
  </dialog>
}
