import { digits, type Color } from './chart'

export type Preference = { color: Color; num: number; choice: 'like' | 'keep' | 'exclude' }
export type Intent =
  | { kind: 'query' } | { kind: 'apply' } | { kind: 'clear' }
  | { kind: 'save'; items: Preference[]; alreadyApplied?: true }
  | { kind: 'ambiguous'; items: Preference[] }
  | { kind: 'remove'; items: Preference[] }
  | { kind: 'once'; text: string }
  | { kind: 'error'; message: string }

const colors = { red: '红球', blue: '蓝球' }
const choices = { keep: '保留', like: '喜欢', exclude: '排除' }
const key = (p: Preference) => p.color + p.num
const byBall = (a: Preference, b: Preference) =>
  a.color === b.color ? a.num - b.num : a.color === 'red' ? -1 : 1

// A number can change its purpose, but never have two purposes in the same update.
export function updatePreferences(current: readonly Preference[], change: readonly Preference[],
  remove = false): Preference[] | string {
  for (const group of [current, change]) {
    const seen = new Set<string>()
    for (const p of group) {
      if (!p || !Object.hasOwn(colors, p.color) || !Object.hasOwn(choices, p.choice)) return '偏好类型有误。'
      if (!Number.isInteger(p.num) || p.num < 1 || p.num > (p.color === 'red' ? 33 : 16)) {
        return p.color === 'red' ? '红球范围为 01–33。' : '蓝球范围为 01–16。'
      }
      if (seen.has(key(p))) return '同色号码只能设置一种偏好，请检查重复号码。'
      seen.add(key(p))
    }
  }
  const result = new Map(current.map(p => [key(p), p]))
  for (const p of change) {
    if (remove) result.delete(key(p))
    else result.set(key(p), p)
  }
  const items = [...result.values()]
  for (const color of ['red', 'blue'] as const) {
    const group = items.filter(p => p.color === color)
    const count = color === 'red' ? 6 : 1
    if (group.filter(p => p.choice === 'keep').length > count) return '最多保留 ' + count + ' 个' + colors[color] + '。'
    if (group.filter(p => p.choice === 'exclude').length > (color === 'red' ? 27 : 15)) {
      return '至少留下 ' + count + ' 个可选' + colors[color] + '。'
    }
  }
  return items.sort(byBall)
}

export function describePreferences(items: readonly Preference[]) {
  const groups = []
  for (const choice of ['keep', 'like', 'exclude'] as const) {
    for (const color of ['red', 'blue'] as const) {
      const numbers = items.filter(p => p.choice === choice && p.color === color).sort(byBall)
      if (numbers.length) groups.push(choices[choice] + colors[color] + ' ' + numbers.map(p => digits(p.num)).join('、'))
    }
  }
  return groups.join('，')
}

export function onceText(items: readonly Preference[]) {
  return describePreferences(items.map(p => p.choice === 'like' ? { ...p, choice: 'keep' } : p))
}

// Only an explicit memory instruction can propose a write. Unmarked picker
// commands and birthdays stay with the existing local one-turn interpreter.
export function preferenceIntent(text: string, allowQuestions = false): Intent | null {
  const line = text.normalize('NFKC').trim().replace(/^(请帮我|请|帮我)\s*/, '').replace(/[。!?]+$/, '').trim()
  if (/^(?:你记住了什么|你记住了哪些号码|(?:查看|查询)(?:我的)?(?:长期)?偏好)$/.test(line)) return { kind: 'query' }
  if (/^按(?:我的)?偏好(?:选号|选一注)?$/.test(line)) return { kind: 'apply' }
  if (/^(?:清空|忘记)(?:我的)?(?:全部|所有|长期)?偏好$/.test(line)) return { kind: 'clear' }

  const remove = /^(?:以后)?(?:别再记住|忘记|忘掉|删除|移除)/
  const like = /^(?:我?最近(?:挺|比较)?|我|挺)喜欢/
  const once = /^(?:仅)?(?:本次|这次)/
  const remember = /^(?:(?:以后|今后)都?\s*)?记住/
  const future = /^(?:以后|今后)都?/
  let kind: 'remove' | 'ambiguous' | 'save' | 'once'
  let rest: string
  if (remove.test(line)) {
    kind = 'remove'
    rest = line.replace(remove, '')
  } else if (like.test(line)) {
    kind = 'ambiguous'
    rest = line.replace(like, '')
  } else if (once.test(line)) {
    kind = 'once'
    rest = line.replace(once, '')
  } else if (remember.test(line) || future.test(line)) {
    kind = 'save'
    rest = line.replace(remember, '').replace(future, '')
  } else return null

  const match = rest.trim().match(/^(保留|带上|我?喜欢|排除|不要|避开)?\s*(红球?|蓝球?)?\s*(\d{1,2}(?:(?:\s*[,、和]\s*|\s+)\d{1,2})*)$/)
  // Introductory phrases such as 这次 or 我喜欢 can also start a question.
  // Keep memory management local even when mixed with an unsupported request.
  if (allowQuestions && !match && (kind === 'once' || kind === 'ambiguous') &&
      !/记住|忘记|清空|删除|移除|长期|以后|今后|偏好/.test(line)) return null
  if (!match || (!match[1] && (kind === 'once' || (kind === 'save' && !remember.test(line)))) ||
    (match[1] && (kind === 'remove' || kind === 'ambiguous'))) {
    return { kind: 'error', message: '请明确指定一组号码，例如「以后保留红球 08、16」或「忘记蓝球 05」。' }
  }
  const color = match[2]?.startsWith('蓝') ? 'blue' : 'red'
  const choice = kind === 'ambiguous' || match[1]?.endsWith('喜欢') ? 'like'
    : ['排除', '不要', '避开'].includes(match[1]) ? 'exclude' : 'keep'
  const values = match[3].split(/[\s,、和]+/).map(Number)
  const items = values.map<Preference>(num => ({ color, num, choice }))
  const checked = updatePreferences([], items, kind === 'remove')
  if (typeof checked === 'string') return { kind: 'error', message: checked }
  if (kind === 'once') return { kind, text: onceText(checked) }
  return { kind, items: kind === 'remove' ? items.sort(byBall) : checked }
}
