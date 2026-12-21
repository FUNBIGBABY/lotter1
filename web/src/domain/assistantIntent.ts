import { batchInstruction, singlePickInstruction } from './assistantBatch'
import { interpret, type Instruction } from './assistantCommands'
import { inheritedDraft, type assistantContext } from './assistantContext'
import { readRequest, queryDelta, type RequestFrame } from './assistantRequest'
import { constrainEdit } from './conditionEdit'
import { followQuestion, isBallEdit, type Follow, type Reference } from './assistantFollow'
import { previousUnavailable, toolInstruction } from './assistantTools'
import { parseSolve, type SolveProblem, type SolveSpec } from './solveIntent'
import { historyFollowUp, historyRoute, localHistoryOnly, type HistoryRequest } from './historyQuery'
import { hasResult, type Draw } from './draw'
import { asksForInterpretation, continueLocal, continuesAnalysis, recentVerifiedRows } from './liveAnalysis'
import { periodComparison, type PeriodComparison } from './periodComparison'
import { createHistory, type Draft } from './picker'
import { preferenceIntent, type Intent } from './preferences'
import { rankedPick, type RankedPick } from './rankedPick'
import { strategyIntent, type StrategyIntent } from './strategyIntent'
import { toTicket, type Ticket } from './tickets'
import { pairedFrequency, trendQuery, type TrendQuery } from './trendQuery'

export type AssistantContext = ReturnType<typeof assistantContext> & {
  live: boolean
  deepseek: boolean
  draft: Draft
  history: readonly Draw[]
  all: readonly Draw[]
  saved: readonly Ticket[]
  selected?: Reference | null
  solver?: { previousCode: string | null }
  tools?: { previousCode: string | null; explained?: Reference; history?: HistoryRequest | null }
  recent?: { local?: TrendQuery; periods?: PeriodComparison; reference?: Reference }
}

export type AssistantRoute =
  | { kind: 'ranking'; value: RankedPick | string }
  | { kind: 'strategy'; value: StrategyIntent | string }
  | { kind: 'preference'; value: Intent }
  | { kind: 'comparison'; value: PeriodComparison | string }
  | { kind: 'lookup'; value: TrendQuery | string }
  | { kind: 'instruction'; value: Instruction | string; reason?: SolveProblem['reason'] | 'invalid' }

const noPick = '当前对话没有可引用的候选号，请先生成一注或点选有号码的答复。'
const noReply = '当前没有可引用的答复，请点「追问」或写明新问题和期数。'
const cancelled = '已取消引用。请重新选择要追问的答复，或写明独立的新要求。'

function conditionalPick(text: string, ctx: AssistantContext, spec: SolveSpec, draft: Draft, sample?: Reference): AssistantRoute {
  const avoid = spec.rules.some(rule => rule.kind === 'avoid_previous')
  const previous = avoid ? ctx.all.at(-1) : undefined
  if (avoid && (!previous || previous.code !== ctx.solver?.previousCode ||
      previous.resultState !== 'verified' || !hasResult(previous))) {
    return { kind: 'instruction', value: previousUnavailable }
  }
  return { kind: 'instruction', value: {
    action: 'ask', label: text.trim(), draft: { ...draft, pick: draft.locked },
    ...(spec.count > 1 && { count: spec.count }), solve: { spec, previous, sample },
  } }
}

function withContext(text: string, ctx: AssistantContext, follow: Follow | string, request: RequestFrame, addRules = false): AssistantRoute {
  if (typeof follow === 'string') return { kind: 'instruction', value: follow }
  const source = ctx.available.get(follow.reference)
  if (!source) return { kind: 'instruction', value: noReply }
  if (source.reviewRequired && (follow.edit || addRules)) {
    return { kind: 'instruction', value: '请先回看这版号码并点「以这版继续」，核实原条件。' }
  }
  let draft = ctx.live ? inheritedDraft(ctx.draft, source, follow) : ctx.draft
  if (typeof draft === 'string') return { kind: 'instruction', value: draft }
  if (source.conditions && addRules && !follow.edit) {
    if (ctx.solver && request.repeatOnly) {
      return conditionalPick(text, ctx, source.conditions, draft, follow.reference)
    }
    return { kind: 'instruction', value: '请说「同样的要求，再来一注」，或写明完整的新条件。' }
  }
  if (addRules && !follow.edit) {
    const extra = singlePickInstruction(text, draft, true)
    if (typeof extra === 'string') return { kind: 'instruction', value: extra }
    if (extra) draft = extra.draft
  }
  const checked = constrainEdit(source, draft, follow)
  return { kind: 'instruction', value: typeof checked === 'string' ? checked :
    { action: 'ask', draft, label: text.trim(), follow: checked } }
}

// The composer preview and submit button consume the same decision. No side
// effects here: a local question, a clarification or a cancel cannot spend quota.
export function routeAssistant(text: string, ctx: AssistantContext, request = readRequest(text)): AssistantRoute {
  const route = dispatch(text, ctx, request)
  if (!ctx.live || route.kind !== 'instruction' || typeof route.value === 'string') return route
  const instruction = route.value
  const { action, solve, tool, historyRequest, follow, count } = instruction
  // Denials have priority even if a downstream recognizer found a complete
  // batch or a shortcut. Never turn a clarification into an outbound ask.
  if (request.localOnly && !solve && action !== 'compare') {
    return { kind: 'instruction', value: '未发送给 AI。请写明本机查询范围或具体选号条件。' }
  }
  if (request.declined && (solve || count || (tool && tool.task !== 'explain_ticket') || follow?.edit ||
      action === 'suggest' || action === 'complete')) {
    return { kind: 'instruction', value: '本次不选号。请写明要查询的指标和范围。' }
  }
  if (request.generate && request.count !== undefined && (count ?? 1) !== request.count) {
    return { kind: 'instruction', value: '请写明一个支持的注数和完整条件。' }
  }
  if (!ctx.tools || action !== 'ask') return route
  if (solve) return { kind: 'instruction', value: { ...instruction, localOnly: request.localOnly } }
  if (count || tool || historyRequest || follow || !request.output) return route
  return { kind: 'instruction', value: { ...instruction, expectedOutput: request.output,
    ...(request.output === 'analysis' && { draft: createHistory().present }) } }
}

function dispatch(text: string, ctx: AssistantContext, request: RequestFrame): AssistantRoute {
  const { live, deepseek, draft, history, all, selected, recent } = ctx
  const { line, generate, localOnly, declined } = request
  const lookupText = declined || localOnly ? request.lookupText : text
  const localCtx = { history, all, current: toTicket(draft.pick), previous: selected === undefined ? ctx.previous : null,
    saved: ctx.saved, selected: selected?.candidate, recentRows: live ? recentVerifiedRows : undefined }
  // A complete frequency ranking may use 大号 or 小号 only to break ties.
  if (live && line) {
    const ranking = !declined ? rankedPick(text, history, all, draft, !!selected) : undefined
    if (ranking !== undefined) return { kind: 'ranking', value: ranking }
    if (selected === undefined) {
      if (/^(?:想了解|看看|查一下|请查一下)?(?:上次开奖|上一?期开奖)(?:的)?(?:红球和蓝球|号码|球号|红蓝球)(?:[,。]?不用帮我买)?[。!?]*$/.test(line)) {
        const last = all.at(-1)
        const previousCode = (ctx.tools ?? ctx.solver)?.previousCode
        if (!last || last.code !== previousCode || last.resultState !== 'verified' || !hasResult(last)) {
          return { kind: 'lookup', value: '上期开奖尚未核实，请稍后再查。' }
        }
        return { kind: 'lookup', value: { kind: 'draws', rows: [last] } }
      }
      const pair = generate ? undefined : pairedFrequency(lookupText, history, all, recentVerifiedRows)
      if (pair !== undefined) return { kind: 'lookup', value: pair }
      // Apply a complete change to the last query before considering edits.
      const delta = (recent?.periods || recent?.local) && queryDelta(lookupText)
      if (delta && recent?.periods) {
        const comparison = periodComparison(lookupText, all, recent.periods, delta)
        if (comparison) return { kind: 'comparison', value: comparison }
      }
      if (delta && recent?.local) {
        const result = continueLocal(lookupText, recent.local, all, delta)
        if (result) return { kind: 'lookup', value: result }
      }
    }
    if (declined && !localOnly && deepseek && ctx.tools) {
      // Refusing a new pick does not remove the subject of an explanation.
      const read = toolInstruction(text, { ...ctx, ...ctx.tools }, false)
      if (typeof read === 'string' || read?.tool?.task === 'explain_ticket') {
        return { kind: 'instruction', value: read }
      }
    }
    if (declined || (localOnly && !generate)) {
      const comparison = periodComparison(lookupText, all, recent?.periods)
      if (comparison !== undefined) return { kind: 'comparison', value: comparison }
      const local = !localOnly && deepseek && ctx.tools && asksForInterpretation(lookupText)
        ? undefined : trendQuery(lookupText, localCtx)
      if (local !== undefined) return { kind: 'lookup', value: local }
      if (localOnly || !ctx.tools || !deepseek || !lookupText) {
        return { kind: 'lookup', value: '未发送给 AI。请写明要在本机查询的期数和指标。' }
      }
      return { kind: 'instruction', value: { action: 'ask', label: text.trim(), draft: createHistory().present } }
    }
  }
  if (live && line && ctx.solver) {
    const spec = parseSolve(text, request)
    if (typeof spec === 'string') return { kind: 'instruction', value: spec, reason: 'invalid' }
    if (spec && 'reason' in spec) return { kind: 'instruction', value: spec.message, reason: spec.reason }
    if (spec) {
      if (selected) return { kind: 'instruction', value: '新方案不引用原注，请先取消引用。' }
      return conditionalPick(text, ctx, spec, draft)
    }
  }
  const fresh = live && deepseek && request.reset
  const repeat = live && deepseek && request.repeating
  const editing = live && deepseek && isBallEdit(text)
  const batch = live && line ? batchInstruction(text, draft, deepseek) : undefined
  if (live && ctx.solver && !batch && request.repeating) {
    const reference = selected ?? [...ctx.implicit].reverse().find(r => r.candidate)
    if (reference && ctx.available.get(reference)?.conditions) {
      if (selected === null) return { kind: 'instruction', value: cancelled }
      return withContext(text, ctx, { reference }, request, true)
    }
  }
  if (live && deepseek && ctx.tools) {
    if (!generate && localHistoryOnly(line)) {
      const comparison = periodComparison(text, all, recent?.periods)
      if (comparison !== undefined) return { kind: 'comparison', value: comparison }
      const local = trendQuery(text, { history, all, current: toTicket(draft.pick), previous: ctx.previous,
        saved: ctx.saved, selected: selected?.candidate, recentRows: recentVerifiedRows })
      return { kind: 'lookup', value: local ?? '未发送给 AI。请写明要在本机查询的期数和指标。' }
    }
    const tool = toolInstruction(text, { ...ctx, ...ctx.tools }, batch !== undefined)
    if (tool !== undefined) return { kind: 'instruction', value: tool }
    if (!batch && !editing && !repeat && !generate) {
      if (selected === undefined && ctx.tools.history === null && historyFollowUp(text)) {
        return { kind: 'instruction', value: '开奖数据已变化，请重新指定要分析的期数。' }
      }
      const previousHistory = selected === undefined ? ctx.tools.history ?? recent?.periods : undefined
      const query = historyRoute(text, history, all, previousHistory, selected === undefined ? recent?.local : undefined)
      if (query !== undefined) {
        if (selected) return { kind: 'instruction', value: '历史分析不引用其他答复，请先取消引用。' }
        return { kind: 'instruction', value: typeof query === 'string' ? query : {
          action: 'ask', label: text.trim(), draft: createHistory().present, historyRequest: query,
        } }
      }
    }
  }
  if ((repeat || editing) && batch !== undefined) {
    return { kind: 'instruction', value: '追问暂时只支持一注。生成多注请单独写明条件。' }
  }
  if (batch !== undefined) return { kind: 'instruction', value: batch }
  const strategy = line ? strategyIntent(text) : undefined
  if (strategy !== undefined) return { kind: 'strategy', value: strategy }
  const preference = preferenceIntent(text, deepseek)
  if (preference) return { kind: 'preference', value: preference }

  const continuation = live && continuesAnalysis(text)
  const continuing = continuation && selected === undefined
  const quoted = continuing && recent?.reference
  if (live && line) {
    const comparison = periodComparison(text, all, selected === undefined ? recent?.periods : undefined)
    if (comparison !== undefined) return { kind: 'comparison', value: comparison }
    if (continuing && recent?.local) {
      const local = continueLocal(text, recent.local, all)
      if (local !== undefined) return { kind: 'lookup', value: local }
    }
    if (fresh && selected) return { kind: 'instruction', value: '请先取消引用，再按新要求选号。' }
    if (fresh) {
      if (editing || !/[一1][注组]|选号/.test(line)) {
        return { kind: 'instruction', value: '本次不引用之前的答复，请写明新的选号要求。' }
      }
      return { kind: 'instruction', value: singlePickInstruction(text, draft, true) ?? interpret(text, draft, true) }
    }
    if (deepseek && selected === null && (repeat || editing || continuation)) {
      return { kind: 'instruction', value: cancelled }
    }
    if (editing) {
      return withContext(text, ctx, followQuestion(text, draft, ctx.implicit, selected ?? undefined) ?? noPick, request)
    }
    if (repeat) {
      const reference = selected ?? [...ctx.implicit].reverse().find(r => r.candidate)
      return withContext(text, ctx, reference?.candidate ? { reference } : noPick, request, true)
    }
    if (deepseek && continuing && !quoted && (recent || generate || /思路|再详细|上面|刚才|继续|接着/.test(line))) {
      return { kind: 'instruction', value: noReply }
    }
    if (deepseek && !selected && !continuing && generate) {
      return { kind: 'instruction', value: singlePickInstruction(text, draft, deepseek) ?? interpret(text, draft, deepseek) }
    }
  }
  const interpretText = live && deepseek && (selected || quoted || asksForInterpretation(text))
  if (line && !interpretText) {
    const local = trendQuery(text, localCtx)
    if (local !== undefined) return { kind: 'lookup', value: local }
  }
  const instruction = interpret(text, draft, deepseek)
  // null means the user explicitly removed a reference.
  const canQuote = selected && !/生日|比较/.test(line)
  if (deepseek && selected !== null && (canQuote || typeof instruction === 'object' && instruction.action === 'ask')) {
    const follow = quoted ? { reference: quoted } : followQuestion(text.trim(), draft, ctx.implicit, selected)
    if (follow) return withContext(text, ctx, follow, request, live && generate)
  }
  return { kind: 'instruction', value: instruction }
}
