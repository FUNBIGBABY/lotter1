import { AccountError } from '../data/accountRequest'
import type { components } from '../data/api.generated'
import { invalidPlan, planProblem } from '../domain/conditionPlan'
import { live, personal } from '../trialModes'
import { available, canRepairPlan, modes, validSpending, type AgentMode, type Spending } from './agentBudget'
import { providerError } from './assistantTrialApi'
import { assistantPost } from './conversationApi'

type Api = components['schemas']

// A planning request has no destination conversation, ticket, preferences,
// statistics or editing authority. Its only allowed output is a proposal.
export async function requestPlan(csrf: string, message: string, mode: AgentMode, signal: AbortSignal,
  repair = false, spending?: Spending | null) {
  const problem = planProblem(message)
  if (problem) throw new AccountError(problem)
  if (!live || !personal || !csrf || signal.aborted || !Object.hasOwn(modes, mode) || message !== message.trim() ||
      !spending || !validSpending(spending) || available(spending) < modes[mode].reserve ||
      typeof repair !== 'boolean' || (repair && !canRepairPlan(mode, spending))) {
    throw new AccountError('助手状态已变化，请重新核实。')
  }
  const body: Api['PlanInput'] = {
    message, agent_mode: mode, provider_consent: 'deepseek', plan_consent: true,
    include_workflow: true, include_review: true, include_gaps: true, include_failure: true,
    ...(repair && { repair_consent: true }),
  }
  return assistantPost<Api['PlanReply']>('plan', csrf, body, signal, code => new AccountError(
    code === 'INVALID_SUGGESTION' ? invalidPlan + '输入已保留，请核对本次费用。' : providerError(code, mode) ||
    '未能确认理解结果。未生成号码，已发出的请求可能计费，请核对预算。'
  ), modes[mode].timeout)
}
