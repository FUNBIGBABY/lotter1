import { denial } from './assistantRequest'
import { validDraft } from './book'
import type { Draft } from './picker'

// Recognize an operation, a colour and a list independently. Neither the
// position of the verb nor punctuation determines the polarity of a rule.
type BallClause = { exclude: boolean; blue: boolean; values: number[] }

// “不是 A 就是 B” offers a choice. Require two complete numbers of
// the same stated colour; “不是 A，是 B” remains a correction.
const alternatives = /(?:([红蓝])(?:球|号|色)?)?不是(?:([红蓝])(?:球|号|色)?)?(\d{1,2})号?,?就是(?:([红蓝])(?:球|号|色)?)?(\d{1,2})(?!\d)号?/g
export function normalizeBallChoices(line: string) {
  return line.replace(alternatives, (match, before, left, a, right, b) => {
    const colors = new Set([before, left, right].filter(Boolean))
    return colors.size === 1 ? (before || left || right) + '球' + a + '或' + b : match
  })
}

export const ruleHint = '请写明球色和号码，例如「保留红球 08、16，排除蓝球 05」。'
const keep = /保留|留下|留着|锁定|固定(?:为)?|带上|必须有|必须是|必须保留|一定要有|一定是|必选|包含|要有|留/
const omit = /排除|避开|剔除|去掉|不要带|不要有|别选|别来|别带|不能有|不能选|不能带|不要|不选|不含|不要选|禁止|排掉/
export const hasBallVerb = (text: string) => /保留|排除|固定|锁定|必须有|带上|避开/.test(text) ||
  (/\d/.test(text) && (keep.test(text) || omit.test(text)))
const operation = '(?:' + keep.source + '|' + omit.source + ')'
const numbers = String.raw`\d{1,2}(?!\d)(?:[\s,、和及与]+\d{1,2}(?!\d))*`
const color = '[红蓝]球?'
const stop = String.raw`(?=\s*(?:$|[,、;。!?]|并|再|请|帮|给|来|选|生成|推荐|补齐|补全|参考|根据|按|用|[和及与][红蓝]))`
const linked = '(?:[,和及与、]\\s*(' + color + ')\\s*(' + numbers + '))?'
const forward = new RegExp('(?:(' + color + ')\\s*)?(' + operation + ')\\s*(' + color + ')?\\s*(' +
  numbers + ')(?:\\s*(?:作为|做|当|作)\\s*(' + color + '))?' + linked + stop, 'g')
const backward = new RegExp('(' + color + ')\\s*(' + numbers + ')\\s*(?:都|要|给我|请|必须|务必)*(' + operation + ')' + stop, 'g')
const negated = new RegExp('(?:' + denial.source + '|取消)(?:再|给我|帮我|把|将|让|去|[红蓝球\\d、和\\s])*(?:' +
  keep.source + '|排除|避开|剔除|去掉)')
const valueList = (s: string) => s.split(/[\s,、和及与]+/).map(Number)

export function ballClauses(line: string) {
  const rules: BallClause[] = []
  if (negated.test(line)) return ruleHint
  function add(verb: string, colour: string | undefined, list: string) {
    rules.push({ blue: !!colour?.startsWith('蓝'), exclude: omit.test(verb), values: valueList(list) })
  }
  const normalized = line.replace(/([红蓝]球?)\s*(?:务必|必须|一定要)\s*(?=留下|保留|锁定|排除|避开)/g, '$1')
  let rest = normalized.replace(backward, (_, colour, list, verb) => {
    add(verb, colour, list)
    return ' '
  })
  // A connected list may introduce a second colour. A new verb starts a new
  // condition and cannot silently inherit a previous exclusion.
  rest = rest.replace(forward, (full, before, verb, after, list, tail, next, more) => {
    if ([before, after, tail].filter(Boolean).length > 1) return full
    add(verb, before || after || tail, list)
    if (next) add(verb, next, more)
    return ' '
  })
  return { rules, rest }
}

export function applyBallClauses(base: Draft, rules: BallClause[]): Draft | string {
  const red = new Set(base.pick.reds), blue = new Set<number>()
  if (base.pick.blue != null) blue.add(base.pick.blue)
  const skipRed = new Set(base.excluded.reds), skipBlue = new Set(base.excluded.blues)
  const ordered = (values: Set<number>) => [...values].sort((a, b) => a - b)
  for (const rule of rules) {
    const target = rule.blue ? rule.exclude ? skipBlue : blue : rule.exclude ? skipRed : red
    for (const n of rule.values) {
      if (n < 1 || n > (rule.blue ? 16 : 33)) return rule.blue ? '蓝球范围为 01–16。' : '红球范围为 01–33。'
      target.add(n)
    }
  }
  if (blue.size > 1) return '只能保留一个蓝球，请核对当前试选。'
  const combined = { ...base, pick: { reds: ordered(red), blue: [...blue][0] ?? null },
    excluded: { reds: ordered(skipRed), blues: ordered(skipBlue) } }
  return validDraft(combined) ? combined : '号码与当前试选或规则冲突，或剩余号码不足，请调整后再试。'
}
