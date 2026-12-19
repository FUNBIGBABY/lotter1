import { useLayoutEffect, useRef } from 'react'
import { LockKeyhole } from 'lucide-react'
import { constraints, describe, prompts, type Instruction } from '../domain/assistantCommands'
import { describeEdit } from '../domain/assistantFollow'
import { live, personal } from '../trialModes'
import type { Draw } from '../domain/draw'
import { VerifiedAnalysis } from './VerifiedAnalysis'
import { HistoryPreview } from './HistoryEvidence'
import { available, budgetWarning, preview, yuan, type AgentMode, type Spending } from './agentBudget'

type Props = {
  instruction: Instruction
  range: string
  verified: number
  rows: readonly Draw[]
  ordinary: boolean
  withPreferences: boolean
  allowDirect: boolean
  agentMode?: AgentMode
  spending?: Spending | null
  onConfirm: (remember: boolean) => void
  onCancel: () => void
}

export const privacy = '不会向 DeepSeek 发送聊天原文、账号信息、对话历史或逐期开奖明细。'
export const cost = personal
  ? '会产生 API 费用。每次尝试都计入工作区累计 50 次上限，包括失败和超时。开奖具有随机性。'
  : '本次调用会产生 API 费用，成功后扣 1 次试用额度。开奖随机，选号建议不能预测开奖结果。'
export const fields = '操作类型、汇总统计、生成序号和必要的选号条件'

export function DeepSeekConsent({ instruction, range, verified, rows, ordinary, withPreferences, allowDirect,
  agentMode, spending, onConfirm, onCancel }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const remember = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  const analysis = instruction.action === 'analyze'
  const asking = instruction.action === 'ask'
  const { follow, tool, historyRequest } = instruction
  const maySendResults = !!tool && agentMode !== 'quick'
  const rules = !analysis && constraints(instruction)

  return <dialog className="provider-consent" ref={dialog} aria-labelledby="provider-title"
    aria-describedby="provider-details" onCancel={event => { event.preventDefault(); onCancel() }}>
    <div className="dialog-header">
      <h2 id="provider-title">确认本次 DeepSeek 请求</h2>
      <LockKeyhole size={18} aria-hidden />
    </div>
    <div id="provider-details">
      {agentMode && spending && <p className="provider-cost">
        <strong>{preview(agentMode, !!tool || !!historyRequest)}</strong><br />
        {agentMode === 'deep' && '开启思考，可能需等待约 90 秒。'}当前可用 {yuan(available(spending))}。
        {budgetWarning(spending)}按用量估算，实际费用以 DeepSeek 账单为准。取消不发送。超时可能计费，不自动重试。
      </p>}
      {tool && <div className="provider-tools">
        {tool.task === 'avoid_previous' ? <>
          <strong>避开上期 · 第 {tool.previous.code} 期</strong>
          <p>本机按球色排除{describe(tool.previous)}，生成并验算一注。统计范围不变。</p>
        </> : tool.task === 'explain_ticket' ? <>
          <strong>只读解释 · 本次方案 A</strong>
          <p>仅核算下方引用的一注，不生成或更换号码。</p>
        </> : <>
          <strong>生成一注 · 本次方案 A</strong>
          <p>在本机按本次条件生成、验算，仅展示预览。</p>
        </>}
        {maySendResults ? <p>如需继续生成或解释，第二次请求会重发下方已确认的内容，并附上本次工具返回的
          {tool.task === 'avoid_previous' && '已核实的上期号码或'}单注号码及核算结果。若后续预算不足，保留已核验的本机结果。</p> :
          <p>本次工具结果只在本机处理，不再请求模型。</p>}
      </div>}
      {historyRequest && agentMode ? <HistoryPreview request={historyRequest} mode={agentMode} /> :
        <strong>{instruction.count ? '多注选号 · ' + instruction.count + ' 注' : follow ? '引用追问' : prompts[instruction.action]} · {range}</strong>}
      {instruction.count && <p className="provider-rules">发送注数，整组只请求 1 次。缺注、重复或不符合选号条件时整组不展示，不自动重试。</p>}
      {asking ? <>
        {instruction.expectedOutput && <p className="provider-rules" data-testid="reply-contract">
          {instruction.expectedOutput === 'ticket' ? '本次要生成一注，缺少号码时会提示。' :
            '本次只回答问题，不生成号码，也不发送试选条件。'}
        </p>}
        <p>将向 DeepSeek 发送下方问题原文，请先移除个人信息。</p>
        <p className="provider-question">{instruction.label}</p>
        {follow && <div className="provider-reference">
          <strong>一并发送这条答复的摘录{follow.reference.candidate && '和号码'}</strong>
          <p>{follow.reference.answer}</p>
          {follow.reference.candidate && <p>{describe(follow.reference.candidate)}</p>}
          {follow.edit && <p className="provider-edit">{describeEdit(follow.edit)}</p>}
          {live && !follow.edit && !tool && <p>请核对下方的期数和选号条件。和值、奇偶等要求请在本次问题中写明。</p>}
        </div>}
        {historyRequest ? <p>不发送试选、号码单、历史对话、偏好或账号资料。
          {ordinary ? '本机保存查询范围、统计和答复，不存提问原文。' : '本次问答不存入会话历史。'}</p> : <>
        <p>同时发送 {verified} 期已核实样本的各球次数、操作类型和生成序号。</p>
        {live && <>
          <p>还会发送红球和值、跨度、奇偶、大小、三区、连号、重号和缺失情况的汇总。{!(maySendResults && tool?.task === 'avoid_previous') && '不发送逐期开奖。'}</p>
          <VerifiedAnalysis rows={rows} verified={verified} preview />
        </>}
        <p className="provider-rules">{rules ? '本次发送的选号条件为' + rules : '当前没有锁定或排除号码'}。未锁定的试选不发送。</p>
        <p>{follow ? '不发送其他对话、原提问、长期偏好或账号资料。' : '不发送历史对话、长期偏好或账号资料。'}
          {ordinary ? personal ? '本机保存提问标签、回复和选号条件，不存问题原文。' :
            '账号仅存提问标签、回复和选号条件，不存问题原文。' : personal ? '本次问答不存入会话历史。' : '本次问答不存入账号历史。'}</p>
        </>}
      </> : <>
        <p>DeepSeek 将处理{analysis ? '操作类型和所选范围的汇总统计' : fields}。
          {withPreferences && '选号条件可能包含合并后的偏好号码。'}</p>
        {rules && <p className="provider-rules">本次指定的条件为{rules}。</p>}
        <p>{privacy}</p>
      </>}
      {!agentMode && <p className="provider-cost">{cost}</p>}
      {personal && !tool && !historyRequest && allowDirect && <label className="provider-direct">
        <input type="checkbox" ref={remember} />
        <span>本次对话中，后续「{prompts[instruction.action]}」直接发送给 DeepSeek，按次计费。
          {asking && (live ? '会发送问题原文和对应范围的统计汇总。' : '会发送问题原文。')}
          {agentMode && '切换模式、'}关闭助手或切换对话后恢复确认。</span>
      </label>}
    </div>
    <div className="provider-actions">
      <button type="button" className="secondary" onClick={onCancel}>取消</button>
      <button type="button" className="primary" onClick={() => onConfirm(!!remember.current?.checked)}>确认发送</button>
    </div>
  </dialog>
}
