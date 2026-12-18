import { interpret, type Instruction } from './assistantCommands'
import { periodCount, textProblem } from './assistantQuestion'
import type { Draft } from './picker'

export const batchSizes = [2, 3, 4, 5]
export const insufficient = '当前条件能生成的不同组合不足，请减少注数，或调整保留、排除和偏好。'
const sizeHint = '请指定 2 至 5 注中的一个数量，例如「根据近 20 期走势推荐 3 注」。'
const ruleHint = '请写明球色和号码，例如「保留红球 08、16，排除蓝球 05」。'
const memoryRequest = /(?:按照?|使用|用|根据|参考|结合|沿用)(?:我的)?(?:个人|长期|已有)?偏好/
const memoryChange = /记住|忘记|忘掉|删除|移除|清空|开启|关闭|以后|今后|下次|存入|保存|写入|修改偏好/

// Count combinations without enumerating them. The server repeats this check
// after applying the versioned preferences, before reserving a model call.
export function enoughCombinations({ draft, action, count }: Instruction) {
  if (count == null) return true
  const required = action === 'complete' ? draft.pick : draft.locked
  const available = 33 - draft.excluded.reds.length - required.reds.length
  const needed = 6 - required.reds.length
  let reds = 1
  for (let i = 1; i <= needed; i++) reds = reds * (available - i + 1) / i
  return reds * (required.blue === null ? 16 - draft.excluded.blues.length : 1) >= count
}

// Keep explicit strategy/comparison requests and numbered historical lookups
// on their existing local routes. A batch never implicitly quotes a prior turn.
export function batchInstruction(text: string, draft: Draft, deepseek: boolean): Instruction | string | undefined {
  const line = text.normalize('NFKC').trim().replace(/[。!?]+$/, '')
  if (!line || /策略|比较|对比|本机|免费|号码单|已存第|第\s*[\d零一二三四五六七八九十百两]+\s*[注组]/.test(line)) return
  if (line.replace(/(?:尽可能|尽量)分散|分散一?[些点]/g, '').includes('分散')) return
  if (!/生成|补齐|补全|选|来|给|推荐|预测|要|出|提供|^\s*[\d零一二三四五六七八九十百两]+\s*[注组]/.test(line)) return
  if (/(?:按照?|用)(?:均衡|热号|分散)|^(?:均衡|热号|分散)(?:型|优先)?(?:选|生成|推荐)/.test(line)) return
  // “给我两组，每一组…” specifies a single count. “尽可能分散” is a
  // description of the requested batch, not the local 分散 strategy.
  const request = line.replace(/每\s*[一1]?\s*[注组]/g, ' ')
    .replace(/([上这那])\s*[一1]\s*([注组])/g, '$1$2') // “上一注” is a reference, not a second count.
  const amounts = [...request.matchAll(/([-负+\.\d零一二三四五六七八九十百千两]+)\s*[注组]/g)]
  if (!amounts.length) return
  const count = periodCount(amounts[0][1])
  if (amounts.length === 1 && count === 1) return
  if (amounts.length !== 1 || !batchSizes.includes(count) ||
    /(?:不要|不想|不用|无需|别)(?:再|给我|帮我)?(?:选|生成|推荐|来|给)?\s*[\d一二三四五两]+\s*[注组]/.test(line) ||
    /[\d一二三四五两]\s*(?:到|至|或|~|、|[-–—])\s*[\d一二三四五两]+\s*[注组]/.test(line)) return sizeHint
  const problem = textProblem(text.trim())
  if (problem) return problem
  if (memoryChange.test(line)) {
    return '请在偏好记忆中单独确认长期设置，再生成多注。'
  }
  if (/上一|上次|这注|那注|刚才|刚刚|之前|原来|换掉|不变/.test(line)) return '多注请单独提问，需要保留的号码可以先在图上锁定。'
  const memory = /偏好|记忆/.test(line)
  if (memory && (!memoryRequest.test(line) || /(?:不用|不要|不按|忽略|跳过|不使用|不参考|不沿用).*偏好/.test(line))) {
    return '如需忽略偏好，请使用「策略选号」或在未授权偏好的临时对话中生成。'
  }
  return pickWithRules(text.trim(), request.replace(amounts[0][0], ' '), draft, deepseek, count, memory)
}

// Called only for a new single ticket. Leave plain questions, memory and
// implicit references to their existing handlers.
export function singlePickInstruction(text: string, draft: Draft, deepseek: boolean): Instruction | string | undefined {
  const line = text.normalize('NFKC').trim().replace(/[。!?]+$/, '')
  if (/偏好|记忆|生日/.test(line) || memoryChange.test(line)) return
  if (!verbs.test(line)) return
  const problem = textProblem(text.trim())
  if (problem) return problem
  return pickWithRules(text.trim(), line.replace(/[一1]\s*[注组]/, ' '), draft, deepseek)
}

// Only complete ball lists may become hard constraints. A number followed
// by a unit (期, 连号, 比, 个…) describes something else, not a ball.
const ball = String.raw`(?:[红蓝]球?\s*)?\d{1,2}(?!\d)`
const values = String.raw`${ball}(?:[\s,、和]+${ball})*`
const verbs = /保留|留下|留着|带上|锁定|固定(?:为)?|必须有|必须是|一定是|排除|避开|别选|别来|不能有|不要(?=\s*[红蓝\d])/
const rule = new RegExp(
  String.raw`(?:([红蓝]球?)\s*)?(${verbs.source})\s*(${values})(?:\s*(?:作为|做|当|作)\s*([红蓝]球))?` +
  String.raw`(?=\s*(?:$|[,、;。]|并|再|请|帮|给|来|选|生成|推荐|补齐|补全))`, 'g')

function pickWithRules(label: string, line: string, draft: Draft, deepseek: boolean,
  count?: number, memory = false): Instruction | string | undefined {
  const keep = /保留(?:本行|当前)?(?:已选|手选|试选)|补齐|补全/.test(line)
  if (/(?:不[要用必想能]?|别|取消|无需)\s*(?:再|给我|帮我|把|将|让|\s|[红蓝球\d、和])*(?:保留|留下|留着|锁定|固定|带上|排除|避开|一定是|必须有|必须是)/.test(line)) return ruleHint
  const base = keep ? draft : { ...draft, pick: draft.locked }
  let rest = line.replace(/保留(?:本行|当前)?(?:已选|手选|试选)(?:号码)?/g, '')
    .replace(/([红蓝]球?)\s*(?:务必|必须|一定要)\s*(?=留下|保留)/g, '$1')
    .replace(/([红蓝]球?\s*\d{1,2})\s*(?:给我)?留着(?=\s*[,。;!?]|$)/g, '保留$1')
    .replace(/([红蓝]球?\s*\d{1,2}(?:[\s,、和]+\d{1,2})*)\s*(必须有|必须保留|不能有)/g, '$2$1')
  const rules: string[] = []
  rest = rest.replace(rule, (full, before, verb, list: string, after) => {
    if ((before && after) || ((before || after) && /[红蓝]/.test(list))) return full
    const action = /排除|不要|避开|别选|别来|不能有/.test(verb) ? '排除' : '保留'
    const numbers = (before || after || '') + list
    for (const group of numbers.split(/[\s,、和]+(?=[红蓝])/)) rules.push(action + group)
    return ''
  })
  const unresolved = rest.replace(/不要\s*\d+\s*(?:连号|个连号|比\s*\d+|期)/g, '')
  if (!count && !rules.length) return /\d/.test(unresolved.replace(/\d+\s*期/g, '')) ? ruleHint : undefined
  if (verbs.test(unresolved) || /[红蓝]球?\s*\d/.test(unresolved)) return ruleHint
  const parsed = rules.length ? interpret(rules.join('，'), base) : undefined
  if (typeof parsed === 'string') return parsed
  const combined = parsed?.draft ?? base
  const simple = rest.replace(/\s/g, '').replace(/(?:请|帮我|可以|给我|为我|一下|我想要?|我要|再|另|来|选出?|推荐|生成|补齐|补全|不同的?|号码|球码|方案|组合|双色球|吧|吗|并|[,、]|AI|DeepSeek)/gi, '')
  if (simple && !memory && !deepseek) {
    return count ? '模拟模式请点「多注选号」或输入「生成 3 注」。' : '模拟模式请直接输入保留和排除号码。'
  }
  if (memory && simple.replace(memoryRequest, '').replace(/(?:根据|参考|基于|结合)?(?:最近|近|过去)?[\d一二三四五六七八九十百两]+期(?:走势)?/, '')) {
    return '按偏好生成时只发送统计和选号条件。请单独提问，或输入「按我的偏好选 3 注」。'
  }
  const action = simple && !memory ? 'ask' : keep ? 'complete' : 'suggest'
  const effective = action === 'complete' ? combined : { ...combined, locked: combined.pick }
  return { action, draft: effective, label, ...(count && { count }), ...(memory && { fromPreference: true }) }
}
