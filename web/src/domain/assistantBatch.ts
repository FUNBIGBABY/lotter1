import { interpret, type Instruction } from './assistantCommands'
import { periodCount, textProblem } from './assistantQuestion'
import type { Draft } from './picker'

export const batchSizes = [2, 3, 4, 5]
export const insufficient = '当前条件能生成的不同组合不足，请减少注数，或调整保留、排除和偏好。'
const sizeHint = '请指定 2 至 5 注中的一个数量，例如「根据近 20 期走势推荐 3 注」。'
const ruleHint = '请写明每注的条件，例如「保留红球 08、16，排除蓝球 05，生成 3 注」。'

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
  if (!line || /策略|比较|对比|分散|本机|免费|号码单|已存第|第\s*[\d零一二三四五六七八九十百两]+\s*[注组]/.test(line)) return
  if (!/生成|补齐|补全|选|来|给|推荐|预测|要|出|提供|^\s*[\d零一二三四五六七八九十百两]+\s*[注组]/.test(line)) return
  if (/按(?:照)?(?:均衡|热号)|^(?:均衡|热号)(?:型|优先)?(?:选|生成|推荐)/.test(line)) return
  const amounts = [...line.matchAll(/([-负+\.\d零一二三四五六七八九十百千两]+)\s*[注组]/g)]
  if (!amounts.length) return
  const count = periodCount(amounts[0][1])
  if (amounts.length === 1 && count === 1) return
  if (amounts.length !== 1 || !batchSizes.includes(count) ||
    /[\d一二三四五两]\s*(?:到|至|或|~|、|[-–—])\s*[\d一二三四五两]+\s*[注组]/.test(line)) return sizeHint
  const problem = textProblem(text.trim())
  if (problem) return problem
  if (/记住|忘记|忘掉|删除|移除|清空|开启|关闭|以后|今后|下次|存入|保存|写入|修改偏好/.test(line)) {
    return '请在偏好记忆中单独确认长期设置，再生成多注。'
  }
  if (/上一|上次|这注|那注|刚才|刚刚|之前|原来|换掉|不变/.test(line)) return '多注请单独提问，需要保留的号码可以先在图上锁定。'
  const memory = /偏好|记忆/.test(line)
  const memoryRequest = /(?:按照?|使用|用|根据|参考|结合|沿用)(?:我的)?(?:个人|长期|已有)?偏好/
  if (memory && (!memoryRequest.test(line) || /(?:不用|不要|不按|忽略|跳过|不使用|不参考|不沿用).*偏好/.test(line))) {
    return '如需忽略偏好，请使用「策略选号」或在未授权偏好的临时对话中生成。'
  }
  const keep = /保留(?:本行|当前)?(?:已选|手选|试选)|补齐|补全/.test(line)
  if (/不保留|不锁定|不排除|不要排除|不用排除|不必保留|取消(?:锁定|排除)/.test(line)) return ruleHint
  const label = text.trim()
  const base = keep ? draft : { ...draft, pick: draft.locked }
  // Explicit ball constraints become validated structured fields even when the
  // remaining prose is sent to the model. Never infer balls from the draw count.
  let rest = line.replace(amounts[0][0], ' ').replace(/保留(?:本行|当前)?(?:已选|手选|试选)(?:号码)?/g, '')
  const rules: string[] = []
  const condition = /(保留|带上|锁定|排除|不要|避开)\s*((?:[红蓝]球?\s*)?\d{1,2}(?:[\s,、和]+(?:[红蓝]球?\s*)?\d{1,2})*)(?!\d|\s*期)/g
  rest = rest.replace(condition, (_, verb: string, values: string) => {
    const action = verb === '锁定' ? '保留' : verb
    for (const group of values.split(/[\s,、和]+(?=[红蓝])/)) rules.push(action + group)
    return ''
  })
  if (/保留|带上|锁定|排除|避开|不要(?:红|蓝|\s*\d)|(?:红|蓝)球?\s*\d/.test(rest)) return ruleHint
  const parsed = rules.length ? interpret(rules.join('，'), base) : undefined
  if (typeof parsed === 'string') return parsed
  const combined = parsed?.draft ?? base
  const simple = rest.replace(/\s/g, '').replace(/(?:请|帮我|可以|给我|为我|一下|我想要?|我要|再|另|来|选出?|推荐|生成|补齐|补全|不同的?|号码|球码|方案|组合|双色球|吧|吗|并|[,、]|AI|DeepSeek)/gi, '')
  if (simple && !memory && !deepseek) return '模拟模式请点「多注选号」或输入「生成 3 注」。'
  if (memory && simple.replace(memoryRequest, '').replace(/(?:根据|参考|基于|结合)?(?:最近|近|过去)?[\d一二三四五六七八九十百两]+期(?:走势)?/, '')) {
    return '按偏好生成时只发送统计和选号条件。请单独提问，或输入「按我的偏好选 3 注」。'
  }
  const action = simple && !memory ? 'ask' : keep ? 'complete' : 'suggest'
  const effective = action === 'complete' ? combined : { ...combined, locked: combined.pick }
  return { action, draft: effective, label, count, ...(memory && { fromPreference: true }) }
}
