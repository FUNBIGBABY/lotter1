import { periodCount, textProblem } from './assistantQuestion'
import { updatePreferences, type Preference } from './preferences'
import type { StrategyKind } from './strategyPicks'

const strategies = { 均衡: 'balanced', 热号: 'hot', 分散: 'spread' } as const
export type StrategyIntent = {
  kinds: StrategyKind[]
  once: Preference[]
  memory: 'auto' | 'use' | 'skip'
  keepPick?: boolean
}

const ruleHint = '请写明本次条件，例如「保留红球 08、16，排除蓝球 05」。'
const strategyHint = '请核对策略和条件，例如「比较三种选号策略」或「这次不要 08，按均衡策略选两注」。'
const countHint = '每次可比较 1 至 3 注，请核对注数和策略数量。'
const memoryHint = '策略只使用本次条件。请单独在「偏好记忆」中确认长期修改。'

function compact(text: string) {
  // Keep the boundary between space-separated numbers, including full-width input.
  return text.normalize('NFKC').replace(/(\d)\s+(?=\d)/g, '$1、').replace(/\s/g, '').replace(/[。!?]+$/, '')
}

// Each clause consumes a specific verb and an optional color. A soft preference
// stays a "like", even though ordinary one-shot commands translate it to "keep".
function readRule(text: string, items: Preference[]) {
  const match = text.match(/^(保留|带上|我?喜欢|排除|不要|避开)(红球?|蓝球?)?(\d{1,2}(?![\d注组种])(?:[,、和]\d{1,2}(?![\d注组种]))*)/)
  if (!match) return
  const choice = match[1].endsWith('喜欢') ? 'like' : /排除|不要|避开/.test(match[1]) ? 'exclude' : 'keep'
  const color = match[2]?.startsWith('蓝') ? 'blue' : 'red'
  for (const num of match[3].split(/[,、和]/)) items.push({ choice, color, num: Number(num) })
  return match[0]
}

export function strategyOverrides(text: string): Preference[] | string {
  if (!text.trim()) return []
  const problem = textProblem(text)
  if (problem) return problem
  let rest = compact(text).replace(/^(?:请帮我|请|帮我)/, '')
  const items: Preference[] = []
  while (rest) {
    rest = rest.replace(/^(?:仅)?(?:本次|这次)/, '')
    const rule = readRule(rest, items)
    if (!rule) return ruleHint
    rest = rest.slice(rule.length)
    if (rest) {
      rest = rest.replace(/^(?:[,、;和]|并且?)/, '')
      if (!rest) return ruleHint
    }
  }
  return items.length ? updatePreferences([], items) : ruleHint
}

// "第 2 注" refers to a saved ticket. "近 10 期热号" and "选一注" keep
// their existing meanings unless a strategy is specifically requested.
function requested(line: string) {
  const action = /请给|给我|帮我|我想|我要|来|选[出零一二三四五六七八九十百两多几\d]|生成|推荐|比较|对比/.test(line)
  if (!action && /为什么|怎么理解|有什么区别|什么意思|是什么|解释|上一注|刚才/.test(line)) return false
  if (/策略/.test(line)) return true
  if (/(?:按(?:照)?|用|^)(?:均衡|热号|分散)(?:型|优先)?(?:选|生成|推荐|给我|来|方案|组合)/.test(line)) return true
  if (/(?:均衡|热号|分散)[、和与,](?:均衡|热号|分散)/.test(line)) return true
  if (/已(?:保)?存(?!的?偏好)|号码单/.test(line) && !/生成|选出|给我|推荐/.test(line)) return false
  const amounts = line.replace(/第[\d一二三四五六七八九十百两]+[注组]/g, '')
    .matchAll(/([-负.\d零一二三四五六七八九十百两多几]+)(?:注|组|种(?:选号)?方案)/g)
  return Array.from(amounts).some(match => periodCount(match[1]) !== 1 &&
    (action || match[0] === line || /[注组](?:号码|方案)$/.test(line)))
}

export function strategyIntent(text: string): StrategyIntent | string | undefined {
  const line = compact(text)
  if (!requested(line)) return
  const problem = textProblem(text)
  if (problem) return problem
  if (/记住|记下来|忘记|忘掉|移除|删除|清空|开启|关闭|以后|今后|下次|存入|写入|修改偏好|(?<!已)保存/.test(line)) return memoryHint
  if (/预测|必中|稳赢|中奖率|保证中奖|提高.*概率/.test(line)) return '历史统计不能预测开奖或提高中奖概率，请只指定选号条件。'
  if (/(?:近|过去|最新|这|前)[\d零一二三四五六七八九十百两]+期/.test(line)) return '策略使用图上的当前范围，请先调整期数再试。'

  const kinds: StrategyKind[] = []
  const rules: Preference[] = []
  let memory: StrategyIntent['memory'] = 'auto'
  let keepPick: boolean | undefined
  let count: number | undefined
  let distinct: number | undefined
  let each = false
  let rest = line
  // Consume the entire request. Any unhandled restriction must be corrected
  // locally, even when the beginning looked like a valid strategy.
  while (rest) {
    const rule = readRule(rest, rules)
    const mem = rest.match(/^(忽略|跳过|不要?按|不要?使用|不要?用|不沿用|不参考|按照?|用|使用|沿用|根据|参考|结合)(?:我的)?(?:已有|已存|已保存|账号|只读|长期)?的?(?:偏好记忆|偏好|记忆)/)
    const hand = rest.match(/^(?:(保留|带上|不保留|忽略)(?:当前)?(?:已选|手选|试选)(?:的?号码)?|(?:只|仅)保留锁定(?:的?号码|球)?)/)
    const name = rest.match(/^(均衡|热号|分散)(?:型|优先)?/)
    const perKind = rest.match(/^(?:各|每种)(?:选|选出|来|给我|生成|推荐)?(?:一|1)[注组]/)
    const amount = rest.match(/^([\d零一二三四五六七八九十百两]+)(注|组|种)/)
    const word = rest.match(/^(?:[,、;和与及]|并且?|然后|再|请|能否?|可以|我想要?|我要|帮我|为我|给我|仅?[这本]次|按照?|用|对比|比较|一下|不同的?|个性化|[多几][注组种]|选号|选出?|生成|推荐|来|策略|方案|组合|号码|吗|吧)/)
    const token = rule ?? mem?.[0] ?? hand?.[0] ?? name?.[0] ?? perKind?.[0] ?? amount?.[0] ?? word?.[0]
    if (!token || /^(?:[,、;和与及]|并且?|然后|再|按照?|用)$/.test(rest)) return strategyHint
    if (mem) {
      const value = /^(?:忽略|跳过|不)/.test(mem[1]) ? 'skip' : 'use'
      if (memory !== 'auto' && memory !== value) return '请明确本次使用还是忽略已有偏好。'
      memory = value
    } else if (hand) {
      const value = hand[1] === '保留' || hand[1] === '带上'
      if (keepPick != null && keepPick !== value) return '请明确是否保留已选号码。'
      keepPick = value
    } else if (name) {
      kinds.push(strategies[name[1] as keyof typeof strategies])
    } else if (perKind) {
      each = true
    } else if (amount) {
      const n = periodCount(amount[1])
      if (!Number.isInteger(n) || n < 1 || n > 3) return countHint
      if (amount[2] === '种' && distinct == null) distinct = n
      else if (amount[2] !== '种' && count == null) count = n
      else return countHint
    }
    rest = rest.slice(token.length)
  }

  const once = updatePreferences([], rules)
  if (typeof once === 'string') return once
  const many = /[多几][注组种]/.test(line)
  const size = count ?? distinct ?? (kinds.length === 1 && many ? 3 : kinds.length || 3)
  if (size > 3 || (distinct != null && distinct !== size)) return countHint
  if (!kinds.length) kinds.push(...Object.values(strategies).slice(0, size))
  if (kinds.length === 1 && !each && !distinct) {
    while (kinds.length < size) kinds.push(kinds[0])
  }
  if (kinds.length !== size || (many && size < 2)) return countHint
  if ((distinct || /[多几]种|不同的?策略/.test(line)) && new Set(kinds).size !== size) return countHint
  return { kinds, once, memory, ...(keepPick == null ? {} : { keepPick }) }
}
