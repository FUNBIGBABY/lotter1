import { singlePickInstruction } from './assistantBatch'
import type { Instruction } from './assistantCommands'
import { inheritedDraft, type assistantContext } from './assistantContext'
import { isBallEdit, type Reference } from './assistantFollow'
import { textProblem } from './assistantQuestion'
import { hasResult, type Draw } from './draw'
import { createHistory, type Draft } from './picker'

// The previous draw is retained locally for the confirmation and an independent
// check at delivery. Only the task name crosses the client authorization boundary.
export type ToolRequest =
  | { task: 'avoid_previous'; previous: Draw & { blue: number } }
  | { task: 'explain_ticket' | 'generate_ticket' }

type Context = ReturnType<typeof assistantContext> & {
  draft: Draft
  all: readonly Draw[]
  selected?: Reference | null
  previousCode: string | null
  explained?: Reference
  recent?: { reference?: Reference }
}

// Match the explicit boundaries in api/app/agent_tools.py. Keep other questions
// on their current routes, including local statistics, comparisons and edits.
const previous = '(?:上[一1]?期|前[一1]期|上[一1]?[次回]开奖)'
const skip = '(?:避开|避免|避掉|排除|跳过|去掉|剔除|过滤掉?)'
const negation = new RegExp('(?:不用|不必|不要|无需|不想|不是要|别|不)(?:再|刻意|特意)?' + skip)
const avoid = new RegExp('(?:' + skip + '|不要|不能|不许|不得|别|不选|不用|不带|不含|不取|不重复|不重合)' +
  '(?:再)?(?:选到?|选出|用|带|有|出现|包含|重复|碰到)?(?:跟|和|与)?' + previous +
  '|' + previous + '(?:的|开奖|开出|出现|中奖|过|号码|球|号|红|蓝|和|与|及|、|全部|都|一个|完全|也|要)*' +
  '(?:' + skip + '|不要|不选|不用|别|不能|不重|不同)' +
  '|(?:avoid|exclude|skip)(?:the)?(?:previous|last)draw')
const partial = new RegExp(previous + '(?:的|开奖|开出|中奖|过|所有|全部|那|[一1六6]个?)*(?:红|蓝)(?!蓝)' +
  '|(?:红|蓝)球?(?:都)?(?:' + skip + '|不要|别)(?:跟|和|与)?' + previous)
const newPick = /(?:给我|生成|推荐|来|挑|配|选择?|换|买|想要|求|预测)(?:个|出)?[一1][注组期]|再(?:来|选|给|换)|(?:换|改)[成为到]|另选|重选|重新(?:选|生成)|(?:pick|generate)(?:a)?new/
const explanations = [
  /(?:为什么|为啥|为何|怎么会)(?:你|刚才|刚刚|当时|要|会|这么|这样|如此|是|这注|那注)*(?:选|挑|配|搭配|推荐|用|取|给|红球|蓝球|这组|这注|那组|那注|\d)/,
  /(?:这|那|上)[一1]?[注组].{0,12}(?:为什么|为啥|为何|怎么选|如何选|理由|思路|原因|依据|逻辑)/,
  /(?:解释|说明|说说|讲讲).{0,10}(?:[这那上][一1]?[注组]|选.{0,8}(?:理由|思路|原因|依据|逻辑))/,
  /只解释|只说明|只说理由|别换号|不换号|不要换号|不要改号/,
  /why(?:didyou)?(?:choose|pick|select|this|those)|explain(?:this|that|the)(?:ticket|pick)/,
]
const generic = /^(?:为什么|为啥|为何|(?:再)?(?:详细)?解释(?:一下)?|说说理由|说说思路|怎么选的|如何选的|why)[呢吗。!?]*$/
// Strip only a complete sample prefix and questions the server can answer
// from the resulting ticket. Keep the full label for consent and validation.
const sample = /^(?:请)?(?:根据|参考|按照?|结合)?(?:最近|近|过去)[\d零一二三四五六七八九十百两]+期(?:的)?(?:走势)?[,。]?/
const leader = /[,。]?(?:并|再)?(?:告诉我|说说|看看)?这[一1]?注(?:里|中|的)?红球(?:中|里)?(?:哪个|哪颗|哪几个)(?:出现|开出)(?:次数)?最多[。!?]*$/
const certainty = /[,。](?:选到|选了)?(?:就)?(?:一定|肯定|必定|保证)(?:能|会)?中(?:大|头)?奖(?:吗|么)?[。!?]*$/
const simple = /^(?:请|请你|能否|可以)?(?:让|请)?(?:助手|ai|deepseek)?(?:帮我|给我|为我|我想要|我想|我要)?(?:随机|直接|随便)?(?:给我|选出?|挑|生成|推荐|来|配|机选)?[一1][注组](?:双色球)?(?:号码|球码)?(?:吧|好吗|可以吗|谢谢|吗)?[。!?]*$/i
const noPick = '当前没有可引用的单注，请先生成一注或点选有号码的答复。'
export const previousUnavailable = '紧邻的上期未核实或有缺口，不能用更早的开奖代替。请先核实开奖。'
export const toolConflict = '上期号码与锁定条件冲突或剩余号码不足，请调整条件后再试。'

export function previousConflict({ locked, excluded }: Draft, draw: Draw & { blue: number }) {
  return locked.reds.some(red => draw.reds.includes(red)) || locked.blue === draw.blue ||
    new Set([...excluded.reds, ...draw.reds]).size > 27 || new Set([...excluded.blues, draw.blue]).size > 15
}

export function toolInstruction(text: string, ctx: Context, batch: boolean): Instruction | string | undefined {
  const label = text.trim()
  const line = label.normalize('NFKC').toLowerCase().replace(/\s/g, '')
  if (!line || /偏好|记忆|生日|号码单|已存|策略|比较|对比|免费|本机/.test(line)) return
  const { all, draft, previousCode, selected } = ctx
  const positive = line.replace(/(?:不要|别|不用|不能|无需)(?:再)?(?:给我|帮我)?(?:换|选|生成|来|配)[一1][注组]/g, '')
  const editing = isBallEdit(positive.replace(/(?:别|不要|不)(?:换|改)号(?:码)?/g, ''))
  const recent = selected ?? ctx.explained ?? (ctx.recent ? ctx.recent.reference : ctx.implicit.at(-1))
  const explaining = explanations.some(pattern => pattern.test(line)) || (recent?.candidate && generic.test(line))
  if (!batch && !editing && !newPick.test(positive) && explaining) {
    if (selected === null) return '已取消引用。请先点「追问」选择需要解释的单注。'
    const reference = selected ?? ctx.explained ?? [...ctx.implicit].reverse().find(r => r.candidate)
    if (!reference?.candidate) return noPick
    const source = ctx.available.get(reference)
    if (!source) return noPick
    const follow = { reference }
    // An explanation is scoped to the original ticket, not the live editor.
    const original = inheritedDraft(createHistory().present, source, follow)
    if (typeof original === 'string') return original
    return { action: 'ask', label, draft: original, follow, tool: { task: 'explain_ticket' } }
  }
  if (negation.test(line) && new RegExp(previous).test(line)) {
    return '请明确是否排除上期号码。无需排除时可直接说「给我一注」。'
  }
  if (avoid.test(line)) {
    if (batch || editing || /第[一二三四五两\d]+[注组]|多注|几注|补齐|补全/.test(line)) {
      return '避开上期目前只支持新选一注，不能同时修改或生成多注。'
    }
    if (partial.test(line.replace(/(?:红球?(?:和|与|及|、)?蓝球?|蓝球?(?:和|与|及|、)?红球?)/g, '双色'))) {
      return '请确认是否同时避开上期红球和蓝球。暂不支持仅排除一种球色。'
    }
    if (selected) return '避开上期会生成新的一注，请先取消引用。'
    const problem = textProblem(label)
    if (problem) return problem
    const last = all.at(-1)
    if (!last || !previousCode || last.code !== previousCode || last.resultState !== 'verified' || !hasResult(last)) {
      return previousUnavailable
    }
    // Remove only the dynamic exclusion before extracting explicit ball lists.
    const rules = singlePickInstruction(label.normalize('NFKC').replace(avoid, ' '), draft, true)
    if (typeof rules === 'string') return rules
    const effective = rules?.draft ?? draft
    if (previousConflict(effective, last)) return toolConflict
    return { action: 'ask', label, draft: effective, tool: { task: 'avoid_previous', previous: last } }
  }
  if (batch || editing) return
  const request = line.replace(sample, '').replace(/^这次/, '').replace(leader, '').replace(certainty, '')
  if (selected === undefined && simple.test(request) && /(?:[帮给为]我|随机|机选|助手|deepseek|ai|随便|选|挑|来|生成|推荐|配)/.test(request)) {
    return { action: 'ask', label, draft, tool: { task: 'generate_ticket' } }
  }
}
