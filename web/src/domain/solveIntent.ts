import type { components } from '../data/api.generated'
import { agentTextLimit, livePeriodPattern, periodCount, textProblem } from './assistantQuestion'
import { readRequest, ticketUnits } from './assistantRequest'
export { localOnly as localSolveOnly } from './assistantRequest'

export type SolveSpec = components['schemas']['SolveSpec']
type Rule = components['schemas']['SolveRule']
type Part = Pick<Rule, 'kind' | 'values'> & { length: number }

const countHint = '请明确写出一次生成 1 至 5 注，例如「给我三注，每注三奇三偶」。'
const noModel = /(?:不(?:用|要|想|需|必)|别|无需)(?:再)?(?:让|用|调用)?(?:AI|DeepSeek)/gi
const targetHint = '请核对指定的注序，整组要求可用「每注」，单独要求请写「第几注」。'
const colorHint = '请注明球色和号码，例如「第三注不要蓝球 08」或「每注带红球 08、16」。'
const verbHint = '请分别写明红蓝球要保留还是排除，例如「排除蓝球 08，保留红球 01」。'
const ratioHint = '红球共六个，请核对形态数量，例如「三奇三偶，三区各两个」。'
const unknown = '还有条件无法确认，未生成号码。请分开写明每注、指定注和整组的要求。'
const frequencyHint = '请写清红球个数和最低出现次数，例如「每注至少一个红球近20期开过5次或更多」。'
const sizeHint = '红球按 01 至 16 为小、17 至 33 为大。请按此分界写明大小个数。'
const count = /(?<!第)([负+.\d零一二三四五六七八九十百千两-]+)[注组]/g
const issue = /(?<!\d)第?\d{7}(?:期?(?:至|到|[-~—–])第?\d{7}期?|期)(?!\d)/g
const previous = /^(?:(?:避开|避免|排除|去掉|剔除|跳过)(?:上期|上次开奖)(?:的)?(?:全部|所有)?(?:红蓝球|开奖号码|中奖号码|同色球|号码|号)?|(?:别|不要|不能|不|避免)(?:和|跟|与)上期(?:有)?(?:重号|重复))/
const previousHint = '避开上期会同时排除上期红球和蓝球，请确认两种球色。'
const shapeOnly = /(?:都|全部?)(?:是|要|选|为)?[大小单双](?![注组])|蓝球?(?:必须|一定|要求)?(?:选|用|是|为|要|取)?[单双](?![注组])/
const complex = /和值|跨度|连号|连码|连续|奇|偶|单双|双单|[单双]数|[大小]比|[大小]号|大[小\d一二三四五六]|小[大\d一二三四五六]|[三3]区|每区|两两|重[合复叠两\d一二三四五六红]|[红蓝].{0,10}(?:相同|一样|互异|各异|不同)|(?:开过|出现|开出).*次|第[\d一二三四五六两]+[注组]|尽量(?:带|保留|避开|不要)/
const pair = /^(?:两两(?:之间)?|[注组]间)?的?(?:红球?)?(?:两两(?:之间)?)?(?:最多|至多|不超过|不多于)(?:只能|有|能)?(?:重合|重复|重叠|重|相同)([0-6零一二三四五六两])[个颗枚]?(?:红球?)?/
const overlap = /^(?:两两(?:之间)?|[注组]间)?的?(?:红球?)?(?:两两(?:之间)?)?(?:重复|重合|重叠|相同|重)(?:的?红球?)?(?:个数|数量|数)?(?:最多|至多|不能超过|不超过|不多于)为?([0-6零一二三四五六两])[个颗枚]?(?:红球?)?/
const shared = /^(?:两两(?:之间)?|[注组]间)?(?:最多|至多|不超过|不多于)有?([0-6零一二三四五六两])[个颗枚]?(?:重复|重合|相同)的?红球?/
const twoBlues = /^蓝球[一1]个(?:用|选|取|是|为)(\d{1,2})[,、和]?(?:另(?:外)?)?[一1]个(?:用|选|取|是|为)(\d{1,2})(?!\d)/
const noShared = /^(两两|各注|每注)?红球(两两|之间)?(?:别|不要|不能|避免|无)(?:有|出现)?重号/
const distribution = /蓝球(?:尽量|尽可能|最好|优先)?[一1]个(?:用|选|取|是|为)|红球(?:两两|之间)?(?:别|不要|不能|避免|无)(?:有|出现)?重号/
const unique = /^(?:两两|各注|每注)?([红蓝])(?:球|号)?(?:要求|需要|要|必须|也)?(?:全部|都要|都|全|各|彼此|互相|相互|两两)*(?:互异|各异|不同|不(?:能|要)?(?:相同|一样|重复|重合))/
const oddSmall = /^([0-6一二三四五六两零])[个颗枚]?([奇偶单双大小])(?:数|号|球)?(?:和|配|、|,)?([0-6一二三四五六两零])[个颗枚]?([奇偶单双大小])(?:数|号|球)?/
const ratios = /^(奇偶|偶奇|单双|双单|大小|小大|三区|3区)(?:分布)?(?:比(?:例)?)?(?:要求|必须|要)?(?:是|为|取|等于|:|=)?([0-6一二三四五六两零])[:比/]([0-6一二三四五六两零])(?:[:比/]([0-6一二三四五六两零]))?/
const measureRange = /(和值|跨度)(?:的)?(?:范围|区间)?(?:必须|要求|要)?(?:控制|保持|限制|限定|固定)?(?:在|介于|从|是|为|等于|:|=)?([0-9一二三四五六七八九十百零两]{1,6})(?:(?:到|至|~|—|–|-|和)([0-9一二三四五六七八九十百零两]{1,6})(?:之间)?)?/
const measureLimit = /(和值|跨度)(?:必须|要)?(至少|最少|不低于|不少于|最多|至多|不超过|不高于|不能超过|>=|<=|≥|≤)(\d{1,3})/
const bounds = new RegExp('^' + measureRange.source)
const threshold = new RegExp('^' + measureLimit.source)
const measures = new RegExp(measureLimit.source + '|' + measureRange.source, 'g')

// Reuse the solver's grammar in the ordinary single and batch pick paths.
export function withoutMeasurements(line: string) {
  return line.replace(/(\d)\s+(?=\d)/g, '$1、').replace(/\s/g, '').replace(measures, ' ')
}

const run = /^(?:不要|不能|不许|不得|别|避免|避开|不含|没有|无|禁止|排除)(?:有|出现|带|包含)?(?:([0-6一二三四五六两])个?(?:的)?连[号码]|连[号码]|连续号码|连续([0-6一二三四五六两])个?(?:号|球)?)/
const hits = /^(?:至少|最少|不少于|不低于)(?:有|选|带|包含)?([1-6一二三四五六两])[个颗枚]?红球?(?:在|是)?(?:中|内|里)?(至少|最少)?(?:出现过?|开出过?|开过)了?(至少|最少|不低于|不少于|大于等于)?([\d一二三四五六七八九十百两]+)次(以上|及以上|或更多次?|或以上)?/
const recentHits = /^(?:中|里|内)?(?:出现过?|开出过?|开过)(至少|最少|不低于|不少于)?([\d一二三四五六七八九十百两]+)次(以上|及以上|或更多次?|或以上)?的?红球?(?:要|有)?(?:至少|最少|不少于)(?:有|选|带)?([1-6一二三四五六两])[个颗枚]?/
const colorRule = /^(?:([红蓝])球?)?(保留|留下?|带上?|锁定|固定|包含|有|选|选用|必须有|必须是|一定是|要有|排除|避开|去掉|不要|不选|不含|别选|不能有|不能带|不要带|不要有|别带|是|为|取|用|要)?(?:([红蓝])球?)?(\d{1,2}(?:[,、和或]\d{1,2})*)(?:[做作当]为?([红蓝])球?)?(必须有|必须保留|必选|不能有|不要|不选|任选一个|任选其一)?/

function integer(value: string) {
  const parts = /^([一二两])百(?:零([一二三四五六七八九])|([一二三四五六七八九]?十[一二三四五六七八九]?))?$/.exec(value)
  if (!parts) return periodCount(value)
  const rest = parts[2] ?? parts[3]
  return periodCount(parts[1]) * 100 + (rest ? periodCount(rest) : 0)
}

// Deduplicate references to the same sample, never two different periods.
// The unmodified question is used in consent; only the window parser sees this.
export function solveSampleText(text: string) {
  const periods = new Set<number>()
  return text.normalize('NFKC').replace(livePeriodPattern, (full, n: string) => {
    const size = periodCount(n)
    if (!Number.isInteger(size) || /^(上|前)/.test(full)) return full
    if (periods.has(size)) return ''
    periods.add(size)
    return full
  })
}

function part(m: RegExpMatchArray, kind: Rule['kind'], ...values: number[]): Part {
  return { kind, values, length: m[0].length }
}

function balls(line: string): Part | string | undefined {
  const m = line.match(colorRule)
  if (!m) return
  const [, before, verb, after, digits, end, suffix] = m
  const colors = [before, after, end].filter(Boolean)
  const values = digits.split(/[,、和或]/).map(Number)
  // If a list contains a value above 16, it cannot be a list of blue balls.
  const color = colors[0] ?? (values.some(n => n > 16) && /^带/.test(verb) ? '红' : undefined)
  if (!color || colors.length > 1 || (verb && suffix && !suffix.startsWith('任选'))) return colorHint
  const blue = color === '蓝'
  const avoid = /排除|避开|去掉|不要|不选|不含|别选|不能有|不能带|别带/.test(verb || suffix)
  if (new Set(values).size !== values.length || values.some(n => n < 1 || n > (blue ? 16 : 33))) {
    return '请核对号码范围和重复项。红球 01 至 33，蓝球 01 至 16。'
  }
  const oneOf = digits.includes('或') || suffix?.startsWith('任选')
  if (blue && !avoid && values.length > 1 && !oneOf) return '每注只有一个蓝球。若可任选其一，请写「蓝球 03 或 07」。'
  if (oneOf && (!blue || avoid)) return colorHint
  return part(m, avoid ? blue ? 'avoid_blue' : 'avoid_red' : blue ? 'keep_blue' : 'keep_red', ...values)
}

// Parse one constraint at the start. Callers must still check how much of
// the clause was consumed before treating it as an independently known fact.
export function parseSolveCondition(line: string): Part | string | undefined {
  if (/^[红蓝]球?(?:都|必须)?(?:别|不要|不能|不|避免|排除|避开)(?:和|跟|与)?上期/.test(line)) return previousHint
  const prior = line.match(previous)
  if (prior) {
    if (/^[红蓝]/.test(line.slice(prior[0].length))) return previousHint
    return part(prior, 'avoid_previous')
  }
  const max = line.match(pair) ?? line.match(overlap) ?? line.match(shared)
  if (max) {
    if (!max[0].includes('红')) return '请注明重合的球色，例如「任意两注最多重复两个红球」。'
    return part(max, 'overlap', periodCount(max[1]))
  }
  const different = line.match(unique)
  if (different) return different[1] === '蓝' ? part(different, 'distinct_blue') : part(different, 'overlap', 0)
  const freq = line.match(hits), reverse = line.match(recentHits)
  if (freq || reverse) {
    const min = periodCount(freq ? freq[4] : reverse![2])
    const specified = freq ? freq[2] || freq[3] || freq[5] : reverse![1] || reverse![3]
    if (!specified || !Number.isInteger(min) || min < 1 || min > 100) return frequencyHint
    return part((freq ?? reverse)!, 'frequency', periodCount(freq ? freq[1] : reverse![4]), min)
  }
  const limit = line.match(threshold)
  if (limit) {
    const total = limit[1] === '和值'
    const n = Number(limit[3])
    const min = /少|低|>|≥/.test(limit[2])
    // Include unreachable endpoints when necessary so an impossible bound
    // remains visible to the solver instead of being silently relaxed.
    return min ? part(limit, total ? 'sum' : 'span', n, Math.max(n, total ? 183 : 32))
      : part(limit, total ? 'sum' : 'span', Math.min(n, total ? 21 : 5), n)
  }
  const range = line.match(bounds)
  if (range) {
    const lo = integer(range[2]), hi = range[3] ? integer(range[3]) : lo
    if (Number.isNaN(lo) || Number.isNaN(hi)) return '请写清范围，例如「一百零二」或「一百二十」，也可以直接写数字。'
    if (![lo, hi].every(n => Number.isInteger(n) && n >= 0 && n <= 999) || lo > hi) {
      return '请核对和值或跨度的范围，起点不能大于终点。'
    }
    return part(range, range[1] === '和值' ? 'sum' : 'span', lo, hi)
  }
  const noRun = line.match(run)
  if (noRun) {
    const length = periodCount(noRun[1] || noRun[2] || '2')
    return length >= 2 ? part(noRun, 'run', length - 1) : '请核对连号长度。'
  }
  const allowedRun = line.match(/^(?:最多|至多|不超过)(?:有)?([1-6一二三四五六两])个?连[号码]/)
  if (allowedRun) return part(allowedRun, 'run', periodCount(allowedRun[1]))
  if (/^(?:带上?|有|来|要|出现|包含)?[一1]对连[号码]/.test(line)) {
    return '暂时只能限制最长连号，无法指定要有一对连号。请调整这个条件后再试。'
  }
  const blue = line.match(/^蓝球?(?:必须|一定|要求)?(?:选|用|是|为|要|取)?([奇偶单双])(?:数|号)?/)
  if (blue) return part(blue, 'blue_odd', /[奇单]/.test(blue[1]) ? 1 : 0)
  const zones = line.match(/^(?:[三3]区[均都各]|每个?区[均都各]?)(?:要求|要)?(?:取|选|有|来|分配)?([0-6一二三四五六两])(?:个|颗|球|枚)?/)
  if (zones) return periodCount(zones[1]) === 2 ? part(zones, 'zones', 2, 2, 2) : ratioHint
  const half = line.match(/^(奇偶|大小|单双)(?:数|号)?各(?:取|选|有)?([0-6一二三四五六两])(?:个|颗|球|枚)?/)
  if (half) return periodCount(half[2]) === 3 ? part(half, half[1] === '大小' ? 'small' : 'odd', 3) : ratioHint
  const ratio = line.match(ratios)
  const counts = line.match(oddSmall)
  if (ratio || counts) {
    const name = ratio ? ratio[1] : counts![2] + counts![4]
    const values = ratio ? ratio.slice(2).filter(Boolean).map(periodCount) : [counts![1], counts![3]].map(periodCount)
    const total = values.reduce((a, b) => a + b)
    if (!total || (counts && total !== 6)) return ratioHint
    const absolute = values.map(n => 6 * n / total)
    if (!absolute.every(Number.isInteger)) return ratioHint
    if (name.endsWith('区')) return absolute.length === 3 ? part(ratio!, 'zones', ...absolute) : ratioHint
    if (absolute.length !== 2 || !/^(奇偶|偶奇|单双|双单|大小|小大)$/.test(name)) return ratioHint
    return part((ratio ?? counts)!, /大小|小大/.test(name) ? 'small' : 'odd', absolute[/^[奇单小]/.test(name) ? 0 : 1])
  }
  const all = line.match(/^(?:都|全|全部)(?:是|要|选|为)?([奇偶单双大小])(?:数|号|球)?/)
  if (all) return part(all, /[大小]/.test(all[1]) ? 'small' : 'odd', /[奇单小]/.test(all[1]) ? 6 : 0)
  return balls(line)
}

// A positive generation request and at least one solver-specific signal are
// required. Once admitted, consume every clause or ask for clarification.
// Never silently erase a negative, a target index, or an unfamiliar limit.
export type SolveProblem = { reason: 'unparsed' | 'incomplete' | 'quantity'; message: string }

export function solveIntent(text: string, request = readRequest(text)): SolveSpec | string | undefined {
  const result = parseSolve(text, request)
  return typeof result === 'object' && 'reason' in result ? result.message : result
}

// Only a gap in the command grammar may be reinterpreted. All validation
// failures remain terminal regardless of their user-facing wording.
export function parseSolve(text: string, request: ReturnType<typeof readRequest>): SolveSpec | string | SolveProblem | undefined {
  if (request.declined) return
  const input = request.localOnly ? request.lookupText.normalize('NFKC') : request.line
  let line = (request.unified ? ticketUnits(input) : input).replace(/\n/g, '')
    .replace(/每[一1]([注组])/g, '每$1')
    .replace(/(?:头[一1]|首)([注组])/g, '第一$1')
    .replace(/(?:任意|每|任|任何|任选)[二两2][注组]/g, '两两')
    .replace(/(都|全部?)(?:小于(?:17|十七)|比(?:17|十七)小)(?!\d)/g, '$1小号')
    .replace(/(都|全部?)(?:大于(?:16|十六)|比(?:16|十六)大)(?!\d)/g, '$1大号')
    .replace(/红球[里中]?(不要|不能|别|避免)有?连(?:起来|在一起)的(?:号码|球)?/g, '$1连号')
  if (!/[注组]/.test(line) || /(?:上|那|这)一?[注组]|刚才|之前的|改成|改为|只换|换掉|已存|号码单|上次的|第.+[版轮]|上一版|为什么选/.test(line)) return
  if (/第[\d一二三四五六两]+注(?:不要|排除|别带)\d{1,2}(?!\d|个?连[号码])/.test(line)) return colorHint
  const first = line.matchAll(count).next().value
  if (!first) return
  const size = periodCount(first[1])
  if (request.unified) {
    // A second, equal number quantified by 都/均 is the subject of a
    // shared rule. Never drop a second order, a subset or a new quantity.
    const end = first.index! + first[0].length
    line = line.slice(0, end) + line.slice(end)
      .replace(/([,;。!?:])([\d一二三四五两]+)[注组](?:全都|都|均)/g,
        (match, boundary, amount) => periodCount(amount) === size ? boundary + '每注' : match)
  }
  if (size === 2) {
    if (/[一1]注(?:红球)?偏[大小]/.test(line)) return sizeHint
    // Only an explicitly requested pair makes “one … the other …” exhaustive.
    line = line.replace(/([,、;。:])[一1]([注组])([^注组]+?)另(?:外)?[一1]\2/g, '$1第一$2$3第二$2')
      // The solver always enforces distinct whole tickets, not disjoint reds.
      .replace(/([,;。])(?:别|不要|不能)让?[二两2][注组](?:长得)?(?:一模一样|完全相同|完全一样)(?=[,;。!?]|$)/g, '$1')
  }
  const multiPrevious = size !== 1 && /上[一1]?期|上次开奖|前[一1]期/.test(line)
  const localPick = request.localOnly && request.generate
  if (!localPick && !multiPrevious && !complex.test(line) && !shapeOnly.test(line) && !distribution.test(line)) return
  if (!/买|给我|帮我|挑|生成|推荐|预测|选|想要|我要|来|配|求/.test(line) &&
      !/^(?:请|要|来)?[\d零一二三四五六七八九十两]+[注组]/.test(line)) return
  const problem = textProblem(text, agentTextLimit)
  if (problem) return problem
  if (!Number.isInteger(size) || size < 1 || size > 5) return countHint
  if (line.match(count)?.length !== 1) return { reason: 'quantity', message: countHint }
  const rules: Rule[] = []
  line = line.replace(count, '').replace(issue, '').replace(/上[一1]期|前[一1]期/g, '上期')
    .replace(/最近/g, '近').replace(livePeriodPattern, '')
    .replace(/(?:红球(?:有|要|为|是)?|还要|有|要|为|是)(?=[0-6一二三四五六两零][个颗枚]?[奇偶单双大小区])/g, '')
    .replace(/红球(?=(?:不要|不能|无|别|不含|禁止|避免).{0,4}连[号码])/g, '')
    .replace(/([红蓝]球|和值|跨度)(尽量|尽可能|最好|优先)/g, '$2$1')
    .replace(/不发(?:送)?给(?:AI|DeepSeek)/gi, '')
    .replace(noModel, '')
  let target = 0
  let soft = false
  let needsCondition = false
  let definesSize = false
  while (line) {
    const scope = line.match(/^(?:第([\d零一二三四五六七八九十两]+)|每|各)[注组]/)
    if (scope) {
      if (needsCondition) return { reason: 'incomplete', message: targetHint }
      target = scope[1] ? periodCount(scope[1]) : 0
      if (!Number.isInteger(target) || target > size || (scope[1] && target < 1)) return { reason: 'incomplete', message: targetHint }
      needsCondition = true
      line = line.slice(scope[0].length)
      continue
    }
    const preference = line.match(/^(?:尽量|尽可能|最好|优先|希望|倾向于?)/)
    if (preference) {
      soft = true
      line = line.slice(preference[0].length)
      continue
    }
    const definition = line.match(/^([大小])号(?:是|为|指|从|:|=)(\d{1,2})(?:到|至|~|—|–|-)(\d{1,2})(?=[,、;。!?]|$)/)
    if (definition) {
      const [low, high] = definition[1] === '小' ? [1, 16] : [17, 33]
      if (soft || needsCondition || +definition[2] !== low || +definition[3] !== high) return sizeHint
      definesSize = true
      line = line.slice(definition[0].length)
      continue
    }
    const allocation = line.match(twoBlues)
    if (allocation) {
      if (size !== 2 || target || soft) return '请确认共两注，并将每个蓝球对应的注序写清楚。'
      const values = allocation.slice(1).map(Number)
      if (values.some(n => n < 1 || n > 16) || values[0] === values[1]) return '请指定两个不同的蓝球，范围为 01 至 16。'
      // The user did not assign positions. Both permutations must remain possible.
      rules.push({ kind: 'keep_blue', target: 0, values, soft: false },
        { kind: 'distinct_blue', target: 0, values: [], soft: false })
      if (rules.length > 40) return '一次最多确认 40 条条件，请简化要求。'
      needsCondition = false
      line = line.slice(allocation[0].length)
      continue
    }
    const disjoint = line.match(noShared)
    // A time window may instead refer to repeats from the previous draw.
    // Without one, the preview explicitly names the pairwise red limit.
    if (disjoint && !disjoint[1] && !disjoint[2] && (target || size < 2 || /期|开奖/.test(text))) {
      return '请说明红球是「任意两注不重复」，还是要「避开上期」的全部同色号码。'
    }
    const shape = request.unified && needsCondition &&
      line.match(/^([0-6零一二三四五六两])[个颗枚]([奇偶单双大小])(?:数|号|球)(?=[,;。!?]|$)/)
    const token = shape ? part(shape, /[大小]/.test(shape[2]) ? 'small' : 'odd',
      /[奇单小]/.test(shape[2]) ? periodCount(shape[1]) : 6 - periodCount(shape[1]))
      : disjoint ? part(disjoint, 'overlap', 0) : parseSolveCondition(line)
    if (typeof token === 'string') return token
    if (token) {
      const { length, kind, values } = token
      const group = kind === 'overlap' || kind === 'distinct_blue'
      if (group && size < 2) return '跨注条件需要至少两注。'
      if (group && target && needsCondition) return targetHint
      if (target && kind === 'avoid_previous') return '避开上期需对每注生效，请单独写「每注避开上期」。'
      if (group) target = 0
      rules.push({ target, kind, values, soft })
      if (rules.length > 40) return '一次最多确认 40 条条件，请简化要求。'
      line = line.slice(length)
      // Keep a shared preference or exclusion across an explicit list.
      // A bare colour after a comma needs its own verb to avoid guessing.
      const exclude = kind === 'avoid_blue' || kind === 'avoid_red'
      if (exclude || (soft && (kind === 'keep_red' || kind === 'keep_blue'))) {
        const join = line.match(/^(?:、|和|及|以及|与|跟)/)
        const next = line.slice(join?.[0].length ?? 0)
        const m = next.match(colorRule)
        if (join && m && m[1] && !m[2] && !m[6]) {
          line = exclude ? '排除' + next : next
          needsCondition = false
          continue
        }
        if (!join && /^,?[红蓝]球?\d/.test(line) && !line.replace(/^,/, '').match(colorRule)?.[6]) return verbHint
      }
      soft = false
      needsCondition = false
      continue
    }
    const prefix = line.match(/^(?:[,、;。!?:]|请你?|麻烦|让|用|本机|本地|免费|DeepSeek|AI|帮我|给我|为我|我就?想要?|我要|想要|今天|只买|买|再|来|要求|要|选出?|生成|推荐|预测|配|挑|双色球|号码|球码|并且|同时|但是?|并|以及|且|和|也|的|都|各|满足|必须|一定|有|红球|根据|参考|基于|结合|按照?|过去|近|走势|统计|开奖|中奖球|中奖号码|数据|历史|当前|范围|顺便|顺带|(?:说说|说明|解释|看看|讲讲)(?:一下)?(?:选号|搭配)?(?:思路|理由|原因)|讲讲搭配|吧|吗|谢谢)/i)
    if (!prefix) return { reason: 'unparsed', message: unknown }
    line = line.slice(prefix[0].length)
  }
  if (definesSize && !rules.some(rule => rule.kind === 'small')) return sizeHint
  return rules.length && !soft && !needsCondition ? { count: size, rules } : { reason: 'incomplete', message: unknown }
}
