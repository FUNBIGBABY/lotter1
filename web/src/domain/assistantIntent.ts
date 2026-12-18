import { batchInstruction, singlePickInstruction } from './assistantBatch'
import { interpret, type Instruction } from './assistantCommands'
import { followQuestion, type Reference } from './assistantFollow'
import type { Draw } from './draw'
import { asksForInterpretation, continueLocal, continuesAnalysis, recentVerifiedRows } from './liveAnalysis'
import { periodComparison, type PeriodComparison } from './periodComparison'
import type { Draft } from './picker'
import { preferenceIntent, type Intent } from './preferences'
import { strategyIntent, type StrategyIntent } from './strategyIntent'
import { toTicket, type Ticket } from './tickets'
import { trendQuery, type TrendQuery } from './trendQuery'

type Context = {
  live: boolean
  deepseek: boolean
  draft: Draft
  history: readonly Draw[]
  all: readonly Draw[]
  saved: readonly Ticket[]
  previous: Ticket | null
  implicit: Reference[]
  selected?: Reference | null
  recent?: { local?: TrendQuery; periods?: PeriodComparison; reference?: Reference }
}

export type AssistantRoute =
  | { kind: 'strategy'; value: StrategyIntent | string }
  | { kind: 'preference'; value: Intent }
  | { kind: 'comparison'; value: PeriodComparison | string }
  | { kind: 'lookup'; value: TrendQuery | string }
  | { kind: 'instruction'; value: Instruction | string }

// "一注" can be a saved ticket, an edit target, or a requested output. Only
// a positive generation request takes precedence over a metric like 连号.
function wantsNewPick(line: string) {
  if (/生日|记住|偏好|号码单|已存|查重|本机|免费|第.+[注组]|(?:上|这|那)一?[注组]|刚才|刚刚|不变|不动|别动|换掉|改成|改为/.test(line)) return false
  if (/(?:不用|不想|不要|别|无需)(?:再|给我|帮我)?(?:挑|配|选|生成|推荐|给|来)(?![红蓝\d])|只(?:想)?(?:查|看|统计|分析)/.test(line)) return false
  return /(?:挑|选|配|来|生成|推荐|给我|想要|求|预测|买)(?:个|出)?[一1][注组]|(?:帮我|给我|为我)(?:挑|配|选)(?!的|过)|生成一期|预测最有可能的[一1]注/.test(line)
}

// The composer preview and submit button consume the same decision. No side
// effects here: a local question, a clarification or a cancel cannot spend quota.
export function routeAssistant(text: string, ctx: Context): AssistantRoute {
  const { live, deepseek, draft, history, all, selected, recent } = ctx
  const line = text.normalize('NFKC').replace(/\s/g, '')
  const batch = live && line ? batchInstruction(text, draft, deepseek) : undefined
  if (batch !== undefined) return { kind: 'instruction', value: batch }
  const strategy = line ? strategyIntent(text) : undefined
  if (strategy !== undefined) return { kind: 'strategy', value: strategy }
  const preference = preferenceIntent(text, deepseek)
  if (preference) return { kind: 'preference', value: preference }

  const continuing = live && selected === undefined && continuesAnalysis(text)
  const quoted = continuing && recent?.reference
  if (live && line) {
    const comparison = periodComparison(text, all, selected === undefined ? recent?.periods : undefined)
    if (comparison !== undefined) return { kind: 'comparison', value: comparison }
    if (continuing && recent?.local) {
      const local = continueLocal(text, recent.local, all)
      if (local !== undefined) return { kind: 'lookup', value: local }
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
    const follow = quoted ? { reference: quoted } : continuing && recent
      ? '请点要引用的答复旁的「追问」，或写明新问题和期数。'
      : followQuestion(text.trim(), draft, ctx.implicit, selected)
    if (typeof follow === 'string') return { kind: 'instruction', value: follow }
    if (follow) return { kind: 'instruction', value: { action: 'ask', draft, label: text.trim(), follow } }
  }
  return { kind: 'instruction', value: instruction }
}
