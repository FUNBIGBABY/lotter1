import { periodCount } from './assistantQuestion'
import type { SolveSpec } from './solveIntent'

type Rule = SolveSpec['rules'][number]
const amount = /(?<![零一二两三四五六七八九十百\d])([零一二两三四五六0-6])[个颗枚](?!区|方案|注|期|月)/g
const unspecified = /(?:不必|不是|无需|至少|至多|不低于|不高于|以上|以下|最多|最少|超过|多于|少于|大于|小于|不限|或者)/
const half = /对半|平分|均分|一半|各半|半数|半壁/
const negated = /不|(?<!分)别|禁止|避[免开]|排除|无[须需]/
const singleBound = /(?:和值|总和|跨度|极差)(?:必须|尽量|一定|得|要|需要)?(?:(为|是|等于|正好|恰好|刚好|=)|(不(?:能|得|许|要)?)?(高于|大于|高过|超过|低于|小于|低过|少于|>|<))(\d{1,3})$/
const ratio = /(奇偶|偶奇|单双|双单|大小|小大)(?:比例|比率|比)?(?:必须|尽量|一定|要)?(?:按|为|是|等于|:)?([0-6零一二两三四五六])[:比/]([0-6零一二两三四五六])(?:分配|安排)?$/
const equal = (a: number[], b: number[]) => a.length === b.length && a.every((n, i) => n === b[i])

// Six reds are the population. Only the second quantity in "六个红球里有
// 两颗小号" describes the size of the subset. Count units separately from
// period numbers, occurrence thresholds and the number of regions.
function subset(part: string) {
  const relevant = part.replace(/[六6][个枚颗]红[球色号]|红[球色号](?:共|有)?[六6][个枚颗](?=里|中|当中|里面)/g, '')
  const amounts = [...relevant.matchAll(amount)]
  return amounts.length === 1 ? periodCount(amounts[0][1]) : undefined
}

// Check measurements in the supplied quotation, not every number in
// the question. A quotation can contain several clauses or several
// different assignments. Only a unique value for this measure can veto it.
export function quotedMeasure(rule: Rule, quote: string) {
  const parts = quote.split(/,(?!\d)|[。;!?\n]/)
  const { kind, values } = rule
  if (kind === 'zones') {
    const counts = regionCounts(parts)
    return !counts || equal(counts, values)
  }
  if (kind === 'frequency') {
    const hits = [...quote.matchAll(/([\d零一二两三四五六七八九十百]+)[次回]/g)]
    if (hits.length !== 1 || !/至少|不少于|以上|或更多/.test(quote)) return true
    const owner = parts.find(part => part.includes(hits[0][0]))!
    const count = owner.includes('红') ? subset(owner) : undefined
    const times = periodCount(hits[0][1])
    return (count == null || values[0] === count) && (!Number.isInteger(times) || values[1] === times)
  }
  if (kind === 'sum' || kind === 'span') {
    const [low, high] = kind === 'sum' ? [21, 183] : [5, 32]
    const intervals = new Set<string>()
    for (const part of parts) {
      const sum = /和值|总和|加起来/.test(part)
      const span = /跨度|极差|最大.{0,6}最小.{0,4}差/.test(part)
      if (sum === span || sum !== (kind === 'sum')) continue
      const bound = part.match(singleBound)
      if (bound && !negated.test(part.slice(0, bound.index)) && !/或者/.test(part) && part.match(/\d+/g)?.length === 1) {
        const [, exact, not, comparison, number] = bound
        const above = /高于|大于|高过|超过|>/.test(comparison)
        const step = not ? 0 : 1
        const [a, b] = exact ? [+number, +number] : above !== !!not ? [+number + step, high] : [low, +number - step]
        intervals.add([Math.max(low, a), Math.min(high, b)].join('/'))
        continue
      }
      const ranges = [...part.matchAll(/(?<!\d)(\d{1,3})(?:到|至|~|[-—–])(\d{1,3})(?!\d|期|次|回|个|颗|枚)/g)]
      if (ranges.length !== 1) continue
      const [, lower, upper] = ranges[0]
      intervals.add([Math.max(low, +lower), Math.min(high, +upper)].join('/'))
    }
    return intervals.size !== 1 || intervals.has([Math.max(low, values[0]), Math.min(high, values[1])].join('/'))
  }
  if (kind !== 'odd' && kind !== 'small' && kind !== 'run') return true
  const found = new Set<number>()
  for (const part of parts) {
    if (kind === 'run') {
      if (/或者|不必|不要求|无需/.test(part)) continue
      const cap = part.match(/连号(?:长度)?(?:最多|至多|不(?:能|得|要)?超过|上限为?)([二两三四五六2-6])[个颗枚]?$/)
      if (cap && !negated.test(part.slice(0, cap.index))) found.add(periodCount(cap[1]))
      const forbidden = part.match(/(?:不能|不许|不要|不得|别|禁止|避免)(?:有|出现)?([二两三四五六2-6])[个枚颗]紧?挨(?:着|在一起)$/)
      if (forbidden) found.add(periodCount(forbidden[1]) - 1)
      const limit = part.match(/([二两三四五六2-6])(?:个|颗|枚)?连[号码]|连续([二两三四五六2-6])[个颗枚]/)
      if (!limit) continue
      const length = periodCount(limit[1] ?? limit[2])
      if (/至多|最多|不(?:能|要|得)?超过/.test(part)) found.add(length)
      else if (/禁止|避免|不要|不能|不得|不行|不准|别|不许/.test(part)) found.add(length - 1)
      continue
    }
    if (unspecified.test(part) || /蓝/.test(part)) continue
    const weights = part.match(ratio)
    if (weights && !negated.test(part.slice(0, weights.index)) && (kind === 'small') === weights[1].includes('大')) {
      const a = periodCount(weights[2]), b = periodCount(weights[3])
      const n = 6 * a / (a + b)
      if (Number.isInteger(n)) found.add(/[奇单小]/.test(weights[1][0]) ? n : 6 - n)
      continue
    }
    const positive = kind === 'small' ? /小[号数球]/ : /[奇单][号数球]/
    const negative = kind === 'small' ? /大[号数球]/ : /[偶双][号数球]/
    const pair = kind === 'small' ? /大小|小大/ : /奇偶|单双|偶奇|双单/
    if (half.test(part) && (positive.test(part) || negative.test(part) || pair.test(part))) {
      found.add(3)
      continue
    }
    const n = subset(part)
    if (n == null || positive.test(part) === negative.test(part)) continue
    found.add(positive.test(part) ? n : 6 - n)
  }
  return found.size !== 1 || found.has(values[0])
}

// Bind named regions by identity rather than their order of mention.
// Incomplete or ambiguous partitions cannot establish a distribution.
function regionCounts(parts: string[]) {
  const slots = new Map<number, number>()
  for (const part of parts) {
    if (unspecified.test(part)) continue
    const tag = /(?:(头|首|前|第?[一1])|(中间?|第?[二2])|(后|末|最后[一1]?|第?[三3]))区/.exec(part)
    const quantities = [...part.matchAll(amount)]
    if (tag && quantities.length === 1) {
      const slot = tag[1] ? 1 : tag[2] ? 2 : 3
      if (slots.has(slot)) return
      slots.set(slot, periodCount(quantities[0][1]))
    }
  }
  if (slots.size === 3) return [slots.get(1)!, slots.get(2)!, slots.get(3)!]
  const text = parts.join(',')
  const heading = text.search(/[三3]个?区|每个?区/)
  if (heading < 0) return
  const counts = text.slice(heading).split(/蓝|球号|保留|排除|号段|范围|[至到~—–-]/, 1)[0]
  const sequences = [...counts.matchAll(/(?<!\d)([0-6零一二两三四五六])[个枚颗]?[、,:比/]([0-6零一二两三四五六])[个枚颗]?[、,:比/]([0-6零一二两三四五六])[个枚颗]?(?!\d|期|次|回|号|注|区|[、,]\d)/g)]
  if (sequences.length === 1) {
    const weights = sequences[0].slice(1).map(periodCount)
    const sum = weights.reduce((a, b) => a + b)
    if (sum === 6) return weights
    if (sum && /[:比/]/.test(sequences[0][0])) return weights.map(n => n * 6 / sum)
  }
  if (parts.some(p => !unspecified.test(p) &&
    /(?:[三3]个?区|每个?区).{0,6}(?:平分|均分|平均|各.{0,3}[两二2][颗个枚]|[两二2][颗个枚]红球)/.test(p))) return [2, 2, 2]
}
