import { batchInstruction, singlePickInstruction } from './assistantBatch'
import { interpret, type Instruction } from './assistantCommands'
import { inheritedDraft, type assistantContext } from './assistantContext'
import { followQuestion, isBallEdit, type Follow, type Reference } from './assistantFollow'
import { previousUnavailable, toolInstruction } from './assistantTools'
import { solveIntent, type SolveSpec } from './solveIntent'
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

type Context = ReturnType<typeof assistantContext> & {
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
  | { kind: 'instruction'; value: Instruction | string }

// "一注" can be a saved ticket, an edit target, or a requested output. Only
// a positive generation request takes precedence over a metric like 连号.
function wantsNewPick(line: string) {
  if (/生日|记住|偏好|号码单|已存|查重|本机|免费|第.+[注组]|(?:上|这|那)一?[注组]|刚才|刚刚|不变|不动|别动|换掉|改成|改为/.test(line)) return false
  if (/(?:不用|不想|不要|别|无需)(?:再|给我|帮我)?(?:挑|配|选|凑|生成|推荐|给|来)(?![红蓝\d])|只(?:想)?(?:查|看|统计|分析)/.test(line)) return false
  return /(?:挑|选|配|凑|来|生成|推荐|给我|想要|求|预测|买)(?:个|出)?[一1][注组]|(?:帮我|给我|为我)(?:挑|配|选)(?!的|过)|生成一期|预测最有可能的[一1]注/.test(line)
}

const sameRules = /(?:同样|相同|一样)的?(?:要求|条件|规则)|(?:要求|条件|规则)(?:照旧|一样|不变|相同|同上)|(?:沿用|照搬|照|按|用)(?:上次|上一?[注组]|刚才|之前|原来|刚刚)的?(?:要求|条件|规则)/
function repeatsPick(line: string) {
  return sameRules.test(line) ||
    /(?:跟|和)(?:刚才|上次|上一?[注组])一样/.test(line) && /再来|再选|要求|条件|规则/.test(line) ||
    /^(?:请|帮我|那)?再(?:给我|帮我)?(?:来|配|选|挑|生成|推荐)[一1]注(?:吧|呗|好吗)?[。!?]*$/.test(line)
}

const noPick = '当前对话没有可引用的候选号，请先生成一注或点选有号码的答复。'
const noReply = '当前没有可引用的答复，请点「追问」或写明新问题和期数。'
const cancelled = '已取消引用。请重新选择要追问的答复，或写明独立的新要求。'

function conditionalPick(text: string, ctx: Context, spec: SolveSpec, draft: Draft, sample?: Reference): AssistantRoute {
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

function withContext(text: string, ctx: Context, follow: Follow | string, addRules = false): AssistantRoute {
  if (typeof follow === 'string') return { kind: 'instruction', value: follow }
  const source = ctx.available.get(follow.reference)
  if (!source) return { kind: 'instruction', value: noReply }
  let draft = ctx.live ? inheritedDraft(ctx.draft, source, follow) : ctx.draft
  if (typeof draft === 'string') return { kind: 'instruction', value: draft }
  if (source.conditions && addRules && !follow.edit) {
    const rest = text.normalize('NFKC').replace(/[\s,。!?]/g, '').replace(sameRules, '')
    if (ctx.solver && /^(?:请|那)?(?:再)?(?:给我|帮我)?(?:再)?(?:来|配|选|挑|生成|推荐)?[一1]注(?:吧|呗|好吗)?$/.test(rest)) {
      return conditionalPick(text, ctx, source.conditions, draft, follow.reference)
    }
    return { kind: 'instruction', value: '请说「同样的要求，再来一注」，或写明完整的新条件。' }
  }
  if (addRules && !follow.edit) {
    const extra = singlePickInstruction(text, draft, true)
    if (typeof extra === 'string') return { kind: 'instruction', value: extra }
    if (extra) draft = extra.draft
  }
  return { kind: 'instruction', value: { action: 'ask', draft, label: text.trim(), follow } }
}

// The composer preview and submit button consume the same decision. No side
// effects here: a local question, a clarification or a cancel cannot spend quota.
export function routeAssistant(text: string, ctx: Context): AssistantRoute {
  const { live, deepseek, draft, history, all, selected, recent } = ctx
  const line = text.normalize('NFKC').replace(/\s/g, '')
  // A complete frequency ranking may use 大号 or 小号 only to break ties.
  if (live && line) {
    const ranking = rankedPick(text, history, all, draft, !!selected)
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
      const pair = pairedFrequency(text, history, all, recentVerifiedRows)
      if (pair !== undefined) return { kind: 'lookup', value: pair }
      // "换蓝球再看看" changes the subject of a comparison, not a ticket.
      const color = recent?.periods && /^(?:那|那么)?换(?:成|到)?([红蓝])球再?看(?:看|一下)(?:呢|吧)?[。!?]*$/.exec(line)
      if (color) return { kind: 'comparison', value: periodComparison(color[1] + '球呢', all, recent?.periods)! }
    }
  }
  if (live && line && ctx.solver) {
    const spec = solveIntent(text)
    if (typeof spec === 'string') return { kind: 'instruction', value: spec }
    if (spec) {
      if (selected) return { kind: 'instruction', value: '新方案不引用原注，请先取消引用。' }
      return conditionalPick(text, ctx, spec, draft)
    }
  }
  const fresh = live && deepseek && /(?:不要|不想|不用|无需|别|不再|忽略|忘掉)(?:再)?(?:按|沿用|重复|用|照|参考)?(?:之前|刚才|刚刚|上次|上一?注|原来|同样)的?(?:要求|条件|规则|号码|思路)|重新开始/.test(line)
  const repeat = live && deepseek && !fresh && repeatsPick(line)
  const editing = live && deepseek && isBallEdit(text)
  const batch = live && line ? batchInstruction(text, draft, deepseek) : undefined
  if (live && ctx.solver && !fresh && !batch && (repeatsPick(line) || /^再给我[一1]注[。!?]*$/.test(line))) {
    const reference = selected ?? [...ctx.implicit].reverse().find(r => r.candidate)
    if (reference && ctx.available.get(reference)?.conditions) {
      if (selected === null) return { kind: 'instruction', value: cancelled }
      return withContext(text, ctx, { reference }, true)
    }
  }
  if (live && deepseek && ctx.tools) {
    if (localHistoryOnly(line)) {
      const comparison = periodComparison(text, all, recent?.periods)
      if (comparison !== undefined) return { kind: 'comparison', value: comparison }
      const local = trendQuery(text, { history, all, current: toTicket(draft.pick), previous: ctx.previous,
        saved: ctx.saved, selected: selected?.candidate, recentRows: recentVerifiedRows })
      return { kind: 'lookup', value: local ?? '未发送给 AI。请写明要在本机查询的期数和指标。' }
    }
    const tool = toolInstruction(text, { ...ctx, ...ctx.tools }, batch !== undefined)
    if (tool !== undefined) return { kind: 'instruction', value: tool }
    if (!batch && !editing && !repeat) {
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
      return withContext(text, ctx, followQuestion(text, draft, ctx.implicit, selected ?? undefined) ?? noPick)
    }
    if (repeat) {
      const reference = selected ?? [...ctx.implicit].reverse().find(r => r.candidate)
      return withContext(text, ctx, reference?.candidate ? { reference } : noPick, true)
    }
    if (deepseek && continuing && !quoted && (recent || wantsNewPick(line) || /思路|再详细|上面|刚才|继续|接着/.test(line))) {
      return { kind: 'instruction', value: noReply }
    }
    if (deepseek && !selected && !continuing && wantsNewPick(line)) {
      return { kind: 'instruction', value: singlePickInstruction(text, draft, deepseek) ?? interpret(text, draft, deepseek) }
    }
  }
  const interpretText = live && deepseek && (selected || quoted || asksForInterpretation(text))
  if (line && !interpretText) {
    const local = trendQuery(text, {
      history, all, current: toTicket(draft.pick), previous: selected === undefined ? ctx.previous : null,
      selected: selected?.candidate, saved: ctx.saved, recentRows: live ? recentVerifiedRows : undefined,
    })
    if (local !== undefined) return { kind: 'lookup', value: local }
  }
  const instruction = interpret(text, draft, deepseek)
  // null means the user explicitly removed a reference.
  const canQuote = selected && !/生日|比较/.test(line)
  if (deepseek && selected !== null && (canQuote || typeof instruction === 'object' && instruction.action === 'ask')) {
    const follow = quoted ? { reference: quoted } : followQuestion(text.trim(), draft, ctx.implicit, selected)
    if (follow) return withContext(text, ctx, follow, live && wantsNewPick(line))
  }
  return { kind: 'instruction', value: instruction }
}
