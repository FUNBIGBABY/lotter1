import type { components } from '../data/api.generated'
import { livePeriodPattern, textProblem } from './assistantQuestion'
import { normalizeBallChoices } from './ballClauses'
import { digits } from './chart'
import type { Draft } from './picker'
import { toTicket, type Ticket } from './tickets'
import { validPlan } from './planIdentity'

type Api = components['schemas']
export type Reference = Api['ReplyReference']
type Edit = Api['BallEdit']
export type Follow = { reference: Reference; edit?: Edit }
type Rules = Pick<Draft, 'locked' | 'excluded'>

// Look up each colour independently in the verified window for this question.
// Never extract ball numbers or counts from the model's prose.
export function referenceCounts(ticket: Ticket, counts: Api['DrawFrequencies']) {
  return [
    ...ticket.reds.map(n => ({ label: '红' + digits(n), count: counts.red_counts[n - 1] })),
    { label: '蓝' + digits(ticket.blue), count: counts.blue_counts[ticket.blue - 1] },
  ]
}

export function validReference(value: Reference, issue: string, generation: number) {
  if (!value || Object.keys(value).length !== (value.plan ? 8 : 7) ||
      (value.plan && (!value.candidate || !validPlan(value.plan, 1))) ||
      value.issue !== issue || value.generation !== generation ||
      typeof value.token !== 'string' || !/^[a-f0-9]{64}$/.test(value.token) || textProblem(value.answer, 96) ||
      ![value.from_issue, value.to_issue].every(v => typeof v === 'string' && /^\d+$/.test(v))) return false
  const candidate = value.candidate
  if (candidate === null) return true
  const ticket = toTicket(candidate)
  return !!ticket && Object.keys(candidate).length === 2 && ticket.reds.every((n, i) => n === candidate.reds[i])
}

export function describeEdit({ color, remove, replace_with }: Edit) {
  const old = (color === 'red' ? '红球 ' : '蓝球 ') + digits(remove)
  return (replace_with == null ? '换掉' + old : old + ' 换成 ' + digits(replace_with)) + '，其余号码不变。'
}

// Enumerate at most 33 possible replacements. This also catches new locks or
// exclusions on other balls that make keeping the rest of this ticket impossible.
export function editProblem(old: Ticket | null, edit: Edit, { locked, excluded }: Rules) {
  if (!old || !['red', 'blue'].includes(edit.color) ||
      Object.keys(edit).some(k => !['color', 'remove', 'replace_with'].includes(k))) return '请核对本次换号要求。'
  const red = edit.color === 'red'
  const limit = red ? 33 : 16
  const before = red ? old.reds : [old.blue]
  const required = red ? locked.reds : locked.blue == null ? [] : [locked.blue]
  const skip = red ? excluded.reds : excluded.blues
  const { remove, replace_with: target } = edit
  if (!before.includes(remove)) return '引用的号码中没有这颗球，请检查球色和号码。'
  if (required.includes(remove)) return '要更换的号码已锁定，请先解锁。'
  if (target != null) {
    if (!Number.isInteger(target) || target < 1 || target > limit) return red ? '红球范围为 01–33。' : '蓝球范围为 01–16。'
    if (before.includes(target)) return '新号码与原来同色的号码重复，请换一个。'
    if (skip.includes(target)) return '新号码已排除，请先解除排除或换一个。'
  }
  const incompatible = '保留其余号码与当前锁定或排除条件冲突，请先调整。'
  if (red ? excluded.blues.includes(old.blue) || (locked.blue !== null && locked.blue !== old.blue)
    : old.reds.some(n => excluded.reds.includes(n)) || locked.reds.some(n => !old.reds.includes(n))) return incompatible
  const keep = before.filter(n => n !== remove)
  if (keep.some(n => skip.includes(n))) return incompatible
  for (let n = 1; n <= limit; n++) {
    if (target != null && n !== target) continue
    if (!before.includes(n) && !skip.includes(n) && required.every(ball => keep.includes(ball) || ball === n)) return ''
  }
  return incompatible
}

export function matchesEdit(old: Ticket, edit: Edit, next: Ticket | null) {
  if (!next) return false
  const { remove, replace_with: target } = edit
  if (edit.color === 'blue') {
    return old.reds.every((n, i) => n === next.reds[i]) && next.blue !== remove &&
      (target == null || next.blue === target)
  }
  return next.blue === old.blue && !next.reds.includes(remove) &&
    old.reds.every(n => n === remove || next.reds.includes(n)) && (target == null || next.reds.includes(target))
}

const oneBall = '每次请改一颗球，例如「把红球 03 换成 09」或「换个蓝球」。'
const noTicket = '当前对话没有可引用的候选号，请先生成一注或选择有号码的回复。'
const unchanged = /(?:保持|保留|固定|(?:别|不要|不)(?:动|改|换))(?:全部|所有|原来?的?|六个)?[红蓝]球(?!\d)|[红蓝]球(?:都|保持|全部|先)?(?:别|不要|不)(?:变|动|改|换)(?!成|为|到|\d)/g
const clarify = '请明确要更换的球色和目标号码，例如「红球 08 改成 18」。'
const explicitChange = /换|改成|改为|调成|改掉|只改|改一下/

function editLine(text: string) {
  // “其余五个红球不变” does not lock every red ball or name a number to replace.
  return text.normalize('NFKC').replace(/(\d)\s+(?=\d)/g, '$1、').replace(/\s/g, '')
    .replace(/(?:换成|改成|换到)(?=最近|近|过去|最新)/g, '').replace(livePeriodPattern, '')
    .replace(/换[一1][注组]/g, '')
    .replace(/(?:六个|全部)?([红蓝]球)(?:都|全部)?保留(?=[,;。!?]|$)/g, '$1不动')
    .replace(/(?:其[余它他]|别的|另外|剩下)的?(?:[五六56][颗个]?)?(?:号码|红球|球)?(?:都|全部)?(?:保持)?(?:别|不要|不)[变动改换](?!成|为|到|\d)/g, '其余不变')
}

// A correction must target a ticket, not a statistic or a question like
// “红球是不是 08？”. Keep incomplete corrections local for clarification.
function correction(line: string) {
  if (/是不是|和值|跨度|频次|遗漏|奇偶|比例|\d(?:期|次|个|比|连号|注|组)/.test(line)) return false
  const statement = /刚才|刚刚|之前|(?:上|这|那)[一1]?[注组]|其余不变/.test(line) ? line : normalizeBallChoices(line)
  return /不是(?:[红蓝]球?|\d)|(?:[红蓝]球?|\d号?)[,。;]?应该?[是为]/.test(statement) ||
    /(?:说|写|打|输|选)错了?|更正|纠正/.test(line) && /[红蓝]球?|号码|\d/.test(line)
}

function explicitEdit(change: string) {
  return explicitChange.test(change) && /红|蓝|\d|其他不变|其余不变|换一个/.test(change)
}

export function isBallEdit(text: string) {
  const line = editLine(text)
  return correction(line) || explicitEdit(line.replace(unchanged, ''))
}

function parseEdit(line: string, old: Ticket): Edit | string {
  if (/[+负-]\d|\d{3}|\d\.\d/.test(line)) return clarify
  const negative = /(?:别|不(?:[想要用必能]|需要|是要|是让)?|无需)(?:你|再|给我|帮我)?(?:[把将][红蓝球\d]+)?(?:改|换|调)/
  if (negative.test(line.replace(/能不能/g, ''))) return clarify
  const [left, right, extra] = line.split(/换(?:成|为|到)|改(?:成|为)|调成/)
  const before = left.match(/\d+/g) ?? []
  const after = right?.match(/\d+/g) ?? []
  if (extra != null || before.length > 1 || after.length > 1 || (right != null && !after.length)) return oneBall
  const red = line.includes('红'), blue = line.includes('蓝')
  if (red && blue || /[两二多]个|[两二多]颗/.test(line)) return oneBall
  if (!before.length && !blue) return oneBall
  const remove = before.length ? Number(before[0]) : old.blue
  if (!red && !blue && old.reds.includes(remove) && old.blue === remove) {
    return digits(remove) + ' 在两种颜色中都有，请注明红球或蓝球。'
  }
  return { color: blue || (!red && old.blue === remove) ? 'blue' : 'red', remove,
    ...(after.length && { replace_with: Number(after[0]) }) }
}

// Never send a whole thread. Ordinary questions remain independent unless the
// user selects a card or uses an explicit conversational reference.
export function followQuestion(question: string, rules: Rules, available: Reference[],
  selected?: Reference): Follow | string | undefined {
  const line = editLine(question)
  // “保留红球，蓝球换成 07” names both colours but asks for a single edit.
  // Do not drop a numbered rule; conflicting instructions need clarification.
  const correcting = correction(line)
  const change = line.replace(unchanged, '')
  const editing = correcting || explicitEdit(change) ||
    /(?:不喜欢|去掉|不要|排除).*\d/.test(change) && (!!selected || /上一?注|这注|那注|刚才|不变|保留|不动/.test(change))
  const ticket = editing || /(?:上|这|那|刚才的|刚刚的)一?(?:注|组)|(?:为什么|为啥|为何)(?:[红蓝]球)?(?:会)?选|刚[刚才].*(?:球|号码|选)/.test(line)
  const refers = ticket || /上(?:一?[条轮次]|文)|刚刚|刚才|你说的|这个回答|这段话|再详细|继续(?:说|分析|解释)|接着说|^为什么[呢吗?。!]*$/.test(line)
  if (!refers && !selected) return
  const reference = selected ?? (ticket ? [...available].reverse().find(r => r.candidate) : available.at(-1))
  if (ticket && !reference?.candidate) return noTicket
  if (!reference) return '当前对话没有可引用的回答，请先提问。'
  if (!editing || !reference.candidate) return { reference }
  // Reuse the same ambiguity, range, lock and conflict checks as a direct
  // replacement. Never interpret a lone correction as “choose a random ball”.
  const request = correcting ? change
    .replace(/不是((?:[红蓝]球?)?\d+号?)[,。;]?(?:而?是|应该?[是为]|[改换][成为])/, '$1改成')
    .replace(/应该?[是为]/, '改成') : change
  if (correcting && (!explicitChange.test(request) || request.includes('不是'))) return clarify
  const edit = parseEdit(request, reference.candidate)
  if (typeof edit === 'string') return edit
  const keep = line.match(unchanged)
  if (keep?.some(clause => clause.includes(edit.color === 'red' ? '红' : '蓝'))) {
    return '要更换的球色也被要求保留，请核对后再试。'
  }
  return editProblem(reference.candidate, edit, rules) || { reference, edit }
}
