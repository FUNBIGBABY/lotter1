import { validDraft } from './book'
import type { Follow, Reference } from './assistantFollow'
import type { Interpretation } from './conditionPlan'
import type { Output } from './assistantRequest'
import type { ToolRequest } from './assistantTools'
import type { HistoryRequest } from './historyQuery'
import type { SolveSpec } from './solveIntent'
import type { Draw } from './draw'
import { complete, digits, type Selection } from './chart'
import type { Draft } from './picker'
import type { Ticket } from './tickets'

export type Command = 'complete' | 'suggest' | 'analyze' | 'compare'
export type Instruction = {
  action: Command | 'ask'
  draft: Draft
  label: string
  numbersOnly?: boolean
  expectedOutput?: Output
  localOnly?: boolean
  birthday?: string
  follow?: Follow
  tool?: ToolRequest
  historyRequest?: HistoryRequest
  solve?: { spec: SolveSpec; previous?: Draw; sample?: Reference; interpretation?: Interpretation }
  fromPreference?: boolean
  count?: number
}
export const prompts: Record<Instruction['action'], string> = {
  complete: '保留已选并补齐', suggest: '另选一组', analyze: '分析当前走势', compare: '比较已存方案',
  ask: '自然语言提问',
}

const sorted = (values: readonly number[]) => [...new Set(values)].sort((a, b) => a - b)
const list = (values: readonly number[]) => values.map(digits).join('、')
export function describe(pick: Selection) {
  return [pick.reds.length ? '红球 ' + list(pick.reds) : '', pick.blue ? '蓝球 ' + digits(pick.blue) : '']
    .filter(Boolean).join('，')
}

export function constraints({ action, draft }: Instruction) {
  const { pick, locked, excluded } = draft
  const keep = describe(action === 'complete' ? pick : locked)
  const skip = [excluded.reds.length ? '红球 ' + list(excluded.reds) : '',
    excluded.blues.length ? '蓝球 ' + list(excluded.blues) : ''].filter(Boolean).join('，')
  return [keep && '保留' + keep, skip && '排除' + skip].filter(Boolean).join('。')
}

// Explicit commands and birthdays stay local. A free question still needs
// a separate preview and consent before the original text can leave the page.
export function interpret(text: string, draft: Draft, allowQuestions = false): Instruction | string {
  const line = text.normalize('NFKC').trim().replace(/^(请帮我|请|帮我)\s*/, '').replace(/[。!！?？]+$/, '')
  const direct: [Command, RegExp][] = [
    ['analyze', /^(分析|看看|统计)(当前|最近|这|这一|最近这一|所选)?(一段|段|走势|段走势|范围|开奖|次数|历史|开出次数)?$/],
    ['compare', /^比较(一下)?(已存|已保存的|当前|本期)?(方案|号码|号码单)$/],
    ['suggest', /^(另选一组|再生成|换一组|换一注|选一注|来一注|推荐一组|生成一注|再来一组|选号)$/],
    ['complete', /^(补齐|补齐号码|保留(已选(号码)?|这[一二两三四五六七1-7个]*[颗个]?球)(并)?(补齐)?|补全)$/],
  ]
  for (const [action, match] of direct) {
    if (match.test(line)) return { action, draft, label: line }
  }

  let rule = line
  let birthday: string | undefined
  if (line.includes('生日')) {
    const date = line.match(/^(?:我的)?生日[是为 ]*(?:(\d{4})[-年/.])?(\d{1,2})[-月/.](\d{1,2})[日号]?$/)
    if (!date) return '生日请按「生日 8月16日」输入，只取月和日。'
    const [year, month, day] = [Number(date[1] ?? 2000), Number(date[2]), Number(date[3])]
    const stamp = new Date(Date.UTC(year, month - 1, day))
    if (stamp.getUTCFullYear() !== year || stamp.getUTCMonth() !== month - 1 || stamp.getUTCDate() !== day) {
      return '请核对生日的月份和日期。'
    }
    birthday = list(sorted([month, day]))
    rule = '保留红球 ' + birthday
  }

  const keep = [...draft.pick.reds]
  let blue = draft.pick.blue
  const redOut = [...draft.excluded.reds], blueOut = [...draft.excluded.blues]
  const cleaned = rule.replace(/[,，、 ]*(并|再)?补齐(其他号码|号码)?$/, '').trim()
  let rest = cleaned
  while (rest) {
    const match = rest.match(/^(保留|带上|喜欢|排除|不要|避开)\s*(红球?|蓝球?)?\s*(\d{1,2}(?:[\s,、和]+[0-9]{1,2})*)(?=$|[\s,、])/)
    if (!match) return allowQuestions ? { action: 'ask', draft, label: text.trim() }
      : '请使用下方快捷指令，也可输入「保留红球 08、16，排除蓝球 05」。'
    const values = match[3].split(/[\s,、和]+/).map(Number)
    const red = !match[2]?.startsWith('蓝')
    if (values.some(n => n < 1 || n > (red ? 33 : 16))) return red ? '红球范围为 01–33。' : '蓝球范围为 01–16。'
    if (['排除', '不要', '避开'].includes(match[1])) {
      if (red) redOut.push(...values)
      else blueOut.push(...values)
    } else if (red) keep.push(...values)
    else {
      if (values.some(n => n !== (blue ?? values[0]))) return '只能保留一个蓝球，请核对当前试选。'
      blue = values[0]
    }
    rest = rest.slice(match[0].length).replace(/^[,、\s]+/, '')
  }
  if (!cleaned) return '请先输入指令。'
  const modified = {
    ...draft, pick: { reds: sorted(keep), blue }, excluded: { reds: sorted(redOut), blues: sorted(blueOut) },
  }
  if (!validDraft(modified)) return '号码与当前试选或规则冲突，或剩余号码不足，请调整后再试。'
  return { action: 'complete', draft: modified, label: birthday ? rule : line, birthday }
}

export function needsChange(instruction: Instruction) {
  if (instruction.action === 'complete' && complete(instruction.draft.pick)) return '这组号码已选齐，可直接确认或另选一组。'
  if (instruction.action === 'suggest' && complete(instruction.draft.locked)) return '这组号码已全部锁定，请先解锁要更换的球。'
  return ''
}

// Comparing already visible tickets never sends the book to the simulator.
export function compareTickets(saved: readonly Ticket[], candidate?: Ticket) {
  if (!candidate) {
    if (saved.length < 2) return '请先在本期号码单确认至少两注，再比较已存方案。'
    const counts = Array<number>(34).fill(0)
    const blues = new Set<number>()
    for (const pick of saved) {
      pick.reds.forEach(n => counts[n]++)
      blues.add(pick.blue)
    }
    const common = counts.flatMap((count, n) => count === saved.length ? [n] : [])
    return '本期已存 ' + saved.length + ' 注，覆盖 ' + counts.filter(Boolean).length + ' 个红球、' + blues.size +
      ' 个蓝球。' + (common.length ? '每注都有红球 ' + list(common) + '。' : '没有每注都包含的红球。')
  }
  if (!saved.length) return '本期还没有已存方案。'
  const matches = saved.map(({ reds, blue }, i) => {
    const overlap = reds.filter(n => candidate.reds.includes(n))
    return { index: i + 1, overlap, sameBlue: blue === candidate.blue, count: overlap.length + Number(blue === candidate.blue) }
  })
  const best = matches.reduce((a, b) => a.count >= b.count ? a : b)
  if (best.count === 7) return '与本期第 ' + digits(best.index) + ' 注完全相同。'
  if (!best.count) return '与本期已存方案没有同色相同号码。'
  return '与第 ' + digits(best.index) + ' 注重合最多。' +
    (best.overlap.length ? '相同红球 ' + list(best.overlap) + '，' : '红球均不同，') +
    (best.sameBlue ? '蓝球相同。' : '蓝球不同。')
}
