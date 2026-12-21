import type { components } from '../data/api.generated'
import { unifiedEntry } from '../trialModes'
import { isBallEdit } from './assistantFollow'
import { livePeriodPattern, periodCount } from './assistantQuestion'
import { ballClauses, normalizeBallChoices } from './ballClauses'
import { quotedMeasure } from './planMeasures'
import { parseSolveCondition, type SolveSpec } from './solveIntent'

type Rule = SolveSpec['rules'][number]
type Segment = { targets: number[]; text: string }
const unit = '(?:个?(?:[注张份套]|组(?!合)|单(?!数|号|球|双))|个方案)'
const number = String.raw`(?:\d{1,3}|[零一二两三四五六七八九十]{1,3})`
const positions = number + '(?:(?:、|,|和|与|及|到|至|-|~)第?' + number + '){0,5}'
const edge = '(?:头|首|末|最后)(?:那?[一1]|那)?|(?:[前后]面?|头|中间[的那]?)' + number + '|中间[的那]?'
const remaining = '(?:(?:其余|其[他它]|剩下|剩余|还剩)(?:未点名|没有点名)?|未点名|没有点名)(?:的|那)?'
const marker = new RegExp([
  '(?:第(' + positions + ')|(' + edge + ')|(每[一1]?|各|所有|任意|任何|任选|任|另|其中)(' + number + ')?|(' + number + '))' + unit,
  '(首尾|头尾|两端|两头)(?!差|距)(?:的|那)?(?:[两二2]?' + unit + ')?',
  '(' + remaining + ')(?:(?:每|各|(' + number + '))?' + unit + '|(?![红蓝]?球?号码?|[球个颗枚]))',
].join('|'), 'g')

// Mark paired parity counts before reading ticket units. Substitution is
// length-preserving; clause offsets and evidence remain in the original text.
function markers(line: string) {
  const ratios = line.replace(/([0-6一二三四五六两零][个颗枚]?[单双](?:数|号|球)?[,、和配]?){2}/g,
    pair => pair.replaceAll('单', '奇').replaceAll('双', '偶'))
  // In “两个单数，剩下全双” the remainder completes the six reds,
  // not the unassigned tickets. Preserve offsets for all later subjects.
  const shapes = ratios.replace(/([0-6零一二两三四五六][个颗枚]?([奇偶单双大小])(?:数|号|球)?[,、]?)(其余|剩下|剩余)(?:的)?(?:全|全部|都)(?:是|选|用)?([奇偶单双大小])/g,
    (match, _count, first, rest, last) => /^(?:奇偶|偶奇|单双|双单|大小|小大)$/.test(first + last)
      ? match.replace(rest, '·'.repeat(rest.length)) : match)
  return shapes.matchAll(marker)
}

const join = /^(?:[,、]|和|与|及|以及|跟)$/
const all = [0]
const exceptTail = new RegExp('^(?:[,、])?(?:其余|其他|其它|剩余|剩下|另外)?的?(?:(?:每[一1]?|各|所有|' + number + ')' + unit + ')?')
const unspecified = new RegExp('(?:第几|哪|某|任选|任意|其中|随便|随意)[一1]?' + unit)
const pickOne = new RegExp('(?:挑|选|取|定|抽)(?:出|其中)?[一1]' + unit)
const pending = /(?:待定|未定|没(?:有|想)?定|没想好|(?:先|暂时?)不(?:选定|定|决定|指定)|(?:之后|以后|回头|晚点|稍后|待会儿?|等我|到时|后面)再?(?:说|定|选定|决定|安排|指定|确认))/

// An exhaustive, freely permutable blue assignment has a precise solver
// meaning: every ticket draws from the same pool without replacement.
const oneBlue = '(?:另[外]?)?[一1]' + unit + '(?:用|放|配|选|拿|取)(\\d{1,2})(?!\\d)'
const whichTicket = '哪[一1]?' + unit
const whichBall = '哪[一1]?(?:个|颗|号)(?:蓝[球号]?)?'
const askOrder = '(?:' + whichTicket + '(?:用|放|配|选|拿|取|分到)' + whichBall +
  '|(?:' + whichBall + ')?(?:在|落在?|放在?|放到|分到|分给|给|配给?)?' + whichTicket + ')'
const freeOrder = '(?:(?:随便|随意|任意|不指定|不管)' + askOrder + '|(?:' + askOrder +
  '|顺序|先后|注序)(?:都)?(?:随便|随意|任意|不限|不拘|不重要|可以|行|无所谓|随你(?:安排|分配)?)|不分(?:顺序|先后))'
const allocation = new RegExp('(蓝(?:球|号|色)?(?:(?:' + oneBlue + ')[,、]?){2,5})')
const blueList = /蓝[球号色]?(?:就|只)?(?:从|用|选|取|是|为|定为)?(\d{1,2}(?:[、,和或跟及与]\d{1,2}){1,4})(?:里|中)?(?:挑|选|取)?/
const useOnce = /^(?:[,、]?(?:这[两二三四五2-5]个?号?)?(?:每[个颗号]|各自?|每[个颗]号)(?:都|只)?(?:用|出现|选|放)?[一1]次|[,、]?(?:不能|不许|别|不要|不)重复)/
const orderAfter = new RegExp('^[,、。]?(?:具体)?(' + freeOrder + ')(?=[,;。!?\\n]|$)')
function freeBlues(line: string) {
  const match = allocation.exec(line)
  const list = match ? null : blueList.exec(line)
  const pool = match ?? list
  if (!pool) return
  const total = [...markers(line.slice(0, pool.index))].find(m => m[5])
  const values = list ? list[1].split(/[、,和或跟及与]/).map(Number) :
    [...pool[1].matchAll(new RegExp(oneBlue, 'g'))].map(m => Number(m[1]))
  if (!total || periodCount(total[5]) !== values.length || new Set(values).size !== values.length ||
      values.some(n => n < 1 || n > 16)) return
  const tail = line.slice(pool.index + pool[0].length)
  const once = tail.match(useOnce)?.[0]
  const order = tail.slice(once?.length).match(orderAfter)?.[1]
  if (list ? !once : !order) return
  return { values, order, source: pool[0].replace(/[,、]$/, '') }
}

// A complete series with explicit quantities establishes implicit ordinals.
// The original text remains the source for all quotations.
const stage = new RegExp('(^|[,;。!?\\n])(?:请|麻烦|帮我)?(先|然后|接着|接下来|随后|再)(?:给我|帮我)?(?:来|选|配|做|挑|生成|给|加)?(' + number + ')' + unit, 'g')
// A total may introduce a shared requirement in the final clause. Keep
// the requirement intact so that it is checked against the whole group.
const statedTotal = '(?:一共|共计|总共|合计|总计|共|加起来)(?:这)?(' + number + ')' + unit
const finalCount = new RegExp('[,;。!?\\n]' + statedTotal + '(?:[的都均每各全红蓝][^,;。!?\\n]*)?[,;。!?\\n]*$')
const totals = new RegExp('(?:^|[,;。!?\\n])' + statedTotal + '(?=[,;。!?\\n的都均每各全红蓝]|$)', 'g')
const perPerson = new RegExp('(?:每人|每位|每个人|各自?)(?:都)?(?:要|来|选|配|做|给|拿)?(' + number + ')' + unit, 'g')

// A per-person quantity is neither the total nor an unresolved choice of
// one ticket. Only distinguish it when a separate total was stated.
function scopeLine(line: string, reviewed = true) {
  const counts = new Set([...line.matchAll(totals)].map(m => periodCount(m[1])))
  if (counts.size > 1) return ''
  const [total] = counts
  if (counts.size) {
    for (const amount of line.matchAll(perPerson)) {
      const n = periodCount(amount[1])
      if (!(n >= 1 && n <= total)) return ''
    }
    line = line.replace(perPerson, '每注')
  }
  // Legacy previews without a source review still require a trailing total.
  return reviewed || finalCount.test(line) ? stagedLine(line, total) : line
}

function stagedLine(line: string, statedTotal?: number) {
  const groups = [...line.matchAll(stage)]
  if (groups.length < 2 || groups[0][2] !== '先') return line
  const counts = groups.map(group => periodCount(group[3]))
  const total = counts.reduce((sum, n) => sum + n)
  const before = line.slice(0, groups[0].index)
  const stated = [...markers(before)].find(m => m[5])?.[5]
  if (groups.slice(1).some(group => group[2] === '先') || counts.some(n => !(n >= 1 && n <= 5)) ||
      total > 5 || (stated && periodCount(stated) !== total) ||
      (statedTotal != null && statedTotal !== total)) return ''
  let used = 0
  const batch = line.replace(stage, (_, boundary, _order, count) => {
    const slots = Array.from({ length: periodCount(count) }, () => ++used)
    return boundary + '第' + slots.join('、') + '注'
  })
  return stated || statedTotal ? batch : total + '注,' + batch
}

// A reference may span its antecedent and the instruction that uses it.
// Resolve the last quoted group against the whole batch, never a guessed
// offset in an excerpt that might begin in the middle of the batch.
function quotedStage(line: string, quote: string) {
  const at = line.indexOf(quote)
  if (at < 0 || at !== line.lastIndexOf(quote)) return
  let used = 0
  let slots: number[] | undefined
  for (const group of line.matchAll(stage)) {
    if (group.index! + group[0].length > at + quote.length) break
    const n = periodCount(group[3])
    if (group.index! + group[1].length >= at) slots = Array.from({ length: n }, (_, i) => used + i + 1)
    used += n
  }
  return slots
}

export function unresolvedSubject(line: string) {
  const staged = scopeLine(line)
  if (!staged) return true
  const pool = freeBlues(staged)
  const rest = pool?.order ? staged.replace(pool.order, '') : staged
  const total = [...markers(rest)].find(m => m[5])
  const many = total && periodCount(total[5]) > 1
  return unspecified.test(rest) || !!many && (pickOne.test(rest.slice(total.index! + total[0].length)) ||
    pending.test(line) && /注序|序号|顺序|位置|哪|分配|其中|给谁|先挑|先选/.test(line))
}

export function unresolvedColor(line: string) {
  return /球色|颜色|红[色球号]?(?:还是|或(?:者)?|跟|和|、|与)蓝|蓝[色球号]?(?:还是|或(?:者)?|跟|和|、|与)红/.test(line) &&
    (pending.test(line) || /没(?:有|想)?决定|未决定|没确定|不确定|没想清楚|没选好/.test(line))
}

// The command parser counts all quantities. A named subset (e.g. 前两注)
// or a complete sequence of batches can instead account for the extra
// numbers. Ambiguous alternatives must still be clarified locally.
export function groupedSelection(line: string) {
  const staged = scopeLine(line)
  const totals = [...markers(staged)].filter(m => m[5])
  if (totals.length !== 1) return false
  const size = periodCount(totals[0][5])
  return size > 1 && !!subjects(staged, size)?.named.size
}

// A recipient can follow its condition. Bind only the trailing clause,
// leaving previous conditions with their original subject.
const recipient = /(?:只|仅)?(?:分配|指定|安排|分|交|放|加|留|塞|配|用|归|适用)?(?:给|在|到|进|入|由|归|用于|放|加)$/
function recipientCondition(text: string) {
  const start = Math.max(0, ...[...text.matchAll(/[,;。!?\n](?!\d)/g)].map(m => m.index! + 1))
  const tail = text.slice(start)
  if (!recipient.test(tail) || !/[红蓝]|和值|跨度|奇偶|大小|三区|连号/.test(tail)) return
  const condition = tail.replace(recipient, '').replace(/^(?:请)?[把将]/, '')
    .replace(/(?:不能|别|禁止|不要|不许|不准)$/, '不要')
  return { left: text.slice(0, start), condition }
}

// Read the subject of each clause before inspecting any ball numbers. Strip
// ordinals, total counts and pair quantifiers from the condition text.
function subjects(line: string, size: number, excerpt = false) {
  if (!Number.isInteger(size) || size < 1 || size > 5) return
  const tickets = Array.from({ length: size }, (_, i) => i + 1)
  const assigned = new Set<number>()
  const segments: Segment[] = []
  const named = new Set<number[]>()
  let total: number | undefined
  let targets = all
  let cursor = 0
  let recipientTargets: number[] | undefined
  for (const token of markers(line)) {
    if (token.index! < cursor) continue
    const [, list, relative, quantifier, subset, quantity, ends, rest, restCount] = token
    let before = line.slice(cursor, token.index)
    cursor = token.index! + token[0].length
    let selected = new Set<number>()
    if (list) {
      let previous = 0
      for (const n of list.matchAll(new RegExp(number, 'g'))) {
        const i = periodCount(n[0])
        if (!Number.isInteger(i) || i < 1 || i > size) return
        if (previous && /[到至~-]第?$/.test(list.slice(0, n.index))) {
          if (previous > i) return
          for (let j = previous; j < i; j++) selected.add(j)
        }
        selected.add(i)
        previous = i
      }
    } else if (relative) {
      const digits = relative.match(new RegExp(number))?.[0]
      const n = digits ? periodCount(digits) : 1
      if (!Number.isInteger(n) || n < 1 || n > size) return
      const start = relative.startsWith('中间') ? (size - n) / 2 : /^(后|末|最后)/.test(relative) ? size - n : 0
      if (!Number.isInteger(start)) return
      selected = new Set(tickets.slice(start, start + n))
    } else if (ends) {
      selected = new Set([1, size])
    } else if (quantifier === '另' && subset && assigned.size && periodCount(subset) === size - assigned.size) {
      // "另两份" has unique recipients only when exactly two remain.
      selected = new Set(tickets.filter(i => !assigned.has(i)))
    } else if (rest && (assigned.size || (restCount && !excerpt))) {
      // A short excerpt may omit earlier assignments; only the whole
      // question can establish the complement in that case.
      selected = new Set(tickets.filter(i => !assigned.has(i)))
      if (!assigned.size || (restCount && periodCount(restCount) !== selected.size)) return
      // Once all tickets have a recipient, bare “其余” may refer to the
      // remaining choices on those tickets. It cannot add another ticket.
      if (!selected.size && new RegExp(unit + '$').test(token[0])) return
    } else if (quantity) {
      total ??= periodCount(quantity)
    }
    const onward = selected.size === 1 && line.slice(cursor).match(/^(?:起|开始|往后|及以后)/)
    if (onward) {
      selected = new Set(tickets.slice(Math.min(...selected) - 1))
      cursor += onward[0].length
    }
    const exception = selected.size && line.slice(cursor).match(
      /除[了去]?$/.test(before) ? /^(?:以|之)?外/ : /^[以之除]外/)
    if (exception) {
      before = before.replace(/除[了去]?$/, '')
      cursor += exception[0].length
      cursor += line.slice(cursor).match(exceptTail)![0].length
      selected = new Set(tickets.filter(i => !selected.has(i)))
      if (!selected.size) return
    }
    for (const index of selected) assigned.add(index)
    const post = selected.size && recipientCondition(before)
    if (post) {
      segments.push({ targets, text: post.left })
      targets = recipientTargets = [...selected]
      segments.push({ targets, text: post.condition })
    } else if (selected.size && targets !== all && join.test(before) && !(recipientTargets && before === ',')) {
      // A conjunction joins subjects or recipients on either side of a verb.
      for (const i of selected) if (!targets.includes(i)) targets.push(i)
    } else {
      segments.push({ targets, text: before })
      targets = selected.size ? [...selected] : all
      if (list || relative || ends) named.add(targets)
      recipientTargets = undefined
    }
    // A disjoint pair or "one of the tickets" never establishes a total.
    if (quantifier && /任|另|其中/.test(quantifier) && !subset) return
  }
  segments.push({ targets, text: line.slice(cursor) })
  return { segments, total, named }
}

// A replacement conditional on a future draw is an exclusion. Only
// normalize a complete clause naming the colour, ball and trigger. Never
// modify the text sent to the provider or used as a quotation.
function conditionalExclusions(line: string) {
  return line.replace(/(^|[,;。!?\n])(?:若|如果|一旦|要是)?(?:([红蓝])(?:球|号|色)?(?:遇到|碰到|选到|抽到)|(?:遇到|碰到|选到|抽到)([红蓝])(?:球|号|色)?)(\d{1,2})号?(?:就|则|时)换[一1]?[个颗枚](?=$|[,;。!?\n])/g,
    '$1排除$2$3球$4')
}

const clauseEnd = /,(?!\d)|[;。!?\n]/
const tentativeBall = /^的?([红蓝])[色球号]?(?:本来?想|原[本来]?想|原[本来]?打算|原计划)(?:定|固定|选|用|留)(?:为|在)?(\d{1,2})号?$/
const retraction = /^(?:算了|等等|不对|作废|撤回|我改主意了)$/
const replacementBall = /^的?([红蓝])[色球号]?[改换][成为定选用](\d{1,2})号?$/

// A self-correction can mention a number instead of repeating the colour.
// Accept a local reference only when the immediately preceding requirement
// uniquely contains the retracted value. Never search earlier chat turns.
function itemRevision(line: string, unified = unifiedEntry) {
  const named = /[,;。!?\n](?:(?:刚才|刚刚|前面|之前)(?:说|写|提到)的)?(?:那个|那颗)?(\d{1,2})号?(?:(?:说|写|打|输|填|搞)错|作废|撤回|不要)了?[,;。!?\n]?(?:[把将]?它|([红蓝])[球色号]?)?[换改][成为用选定](\d{1,2})(?=$|[,;。!?\n])/.exec(line)
  const pair = /[,;。!?\n](?:把|将)?(?:([红蓝])[球色号]?)?(\d{1,2})号?[改换][成为用选定](?:([红蓝])[球色号]?)?(\d{1,2})号?(?=$|[,;。!?\n])/.exec(line)
  const pointed = unified && /[,;。!?\n](?:把|将)?(?:刚才|刚刚)(?:说|写|提到)?的(?:([红蓝])[球色号]?)?(\d{1,2})号?[改换][成为用选定](?:([红蓝])[球色号]?)?(\d{1,2})号?(?:,(\d{1,2})号?(?:照旧|不变|保留))?(?=$|[,;。!?\n])/.exec(line)
  const correction = named ?? pair ?? pointed
  if (!correction) return
  const parts = line.slice(0, correction.index).split(clauseEnd)
  if (retraction.test(parts.at(-1)!)) parts.pop()
  const prior = parts.at(-1)
  if (!prior) return
  const subject = [...markers(prior)].at(-1)
  const source = subject ? prior.slice(subject.index! + subject[0].length) : prior
  const { rules, complete } = readConditions(source)
  const from = Number(named ? named[1] : correction[2]), to = Number(named ? named[3] : correction[4])
  const colors = named ? [named[2]] : [correction[1], correction[3]]
  const [old] = rules
  const retained = correction[5]
  if (!complete || rules.length !== 1 || old.soft || !old.kind.startsWith('keep_') ||
      colors.some(color => color && old.kind !== (color === '红' ? 'keep_red' : 'keep_blue')) ||
      (old.kind === 'keep_blue' && old.values.length !== 1) ||
      (retained && (Number(retained) === from || !old.values.includes(Number(retained)))) ||
      !old.values.includes(from) || old.values.includes(to) || to < 1 ||
      to > (old.kind.endsWith('blue') ? 16 : 33)) return
  if (pointed && (new Set(old.values).size !== old.values.length || parts.slice(0, -1).some(part =>
    /[红蓝]/.test(part) && part.match(/\d+/g)?.some(n => Number(n) === from)))) return
  return { from, to, source, kind: old.kind, phrase: correction[0] }
}

// A complete local change is not an edit to a prior ticket. Still inspect
// every other clause and require a unique colour and the original value.
function singleRevision(line: string) {
  const parts = line.split(clauseEnd)
  const i = parts.findIndex(part => replacement.test(part))
  if (i < 1) return
  const j = retraction.test(parts[i - 1]) ? i - 2 : i - 1
  if (j < 0) return
  const change = revisedBall(parts[j], parts[i])
  if (!change) return
  return { ...change, rest: [...parts.slice(0, j), ...parts.slice(i + 1)].join(',') }
}

function hasEdit(line: string) {
  const content = line.replace(/换(?:[一1]?[个种]说法|[一1]?句话说|[一1]?个角度|言之)/g, '')
  return isBallEdit(content) || /[红蓝][色球号]?改[定选用]\d|修改.*(?:号码单|收藏|方案|红球|蓝球)/.test(content)
}

const priorPlan = /上[一1]?(?:次|回)(?!开奖)|上一?版|旧方案|原方案|先前|之前的|前面那|已存|号码单|收藏|沿用|同上|第[\d一二三四五六七八九十两]+版|(?:刚才|刚刚)(?:你|的|推荐|生成|选)|(?:这|那|上)[一1]?[注组套张]/
// A group number alone can be the subject of a new rule. Copying from
// a numbered plan, or asking for its numbers, needs an existing reference.
const numberedReference = /(?:参[考照]|照搬|按照?|套用|复制|(?<![注组份套张])[跟和同])第[\d一二三四五六七八九十百两]+(?:组|套|个?方案)(?=方案|的|红|蓝|号码|一样|相同|一致|照旧|$|[,;。!?\n])/
const refersToPlan = (line: string) => priorPlan.test(line) || numberedReference.test(line)
const relativePosition = (line: string) => line.replace(/(中间|最后|首|末)那(?=[一1]?[注组份套张])/g, '$1')

// Use only explicit evidence from this message. A named group such as
// “中间那注” is local only when its initial choice and revision are proven.
export function planOrigin(line: string, unified = unifiedEntry) {
  const editing = hasEdit(line)
  if (editing && scopedNewBatch(line, unified)) return 'revision'
  if (editing || (unified && refersToPlan(relativePosition(line)))) return 'prior'
  return 'plain'
}

function scopedNewBatch(line: string, unified: boolean) {
  const total = [...markers(line)].find(m => m[5])
  if (!total) return false
  const lead = line.slice(0, total.index)
  if (lead && !/(?:给我?|生成|做|出|来|推荐|选|配|凑|挑|想要|帮[忙我]想|安排|弄|整|开)(?:出|一共|总计|全新|新的?|一下|双色球|号码)*(?:共)?$/.test(lead)) return false
  const count = periodCount(total[5])
  const change = count === 1 && itemRevision(line, unified)
  const normalized = conditionalExclusions(change ? line.replace(change.phrase, '') :
    (count === 1 ? singleRevision(line)?.rest : undefined) ?? line)
  const rest = unified ? relativePosition(normalized) : normalized
  if (unified && refersToPlan(rest)) return false
  if (/上次|刚才|刚刚|之前|原来|原有|原先|原注|原方案|旧号|现有|已有|已存|已选|修改|改掉|换掉|只改|只换|不动|不变|(?:这|那|上)[一二两三四五1-5]?[注组份套张]/.test(rest) ||
      /号码单|收藏|前一[注组份套张]|照旧|沿用|同上/.test(normalized)) return false
  if (normalized !== line) {
    return count >= 1 && count <= 5 && !hasEdit(normalized)
  }
  const staged = scopeLine(line)
  const size = staged === line ? count : periodCount([...markers(staged)].find(m => m[5])?.[5] ?? '')
  const parts = size >= 2 && subjects(staged, size)
  if (!parts) return false
  // A bare quantity can describe an existing group. Require a self-contained
  // change to an earlier choice when there is no new-selection verb.
  if (!lead || rest !== normalized) return parts.segments.some((part, i) =>
    i > 0 && parts.named.has(part.targets) && !!revisedGroup(parts.segments[i - 1], part, unified))
  return parts.segments.some(p => p.targets !== all)
}

const relation = (rule: Rule) => ['distinct_blue', 'overlap', 'avoid_previous'].includes(rule.kind)
const preference = /尽量|尽可能|最好|优先|偏好|倾向于?|希望(?!你|帮)|能的话/
const mandatory = /必须|务必|一定要?|绝对|强制/
const optionalTail = /^(?:[这那](?:[一1]?(?:条|项|点|个)(?:要求)?)?|上面这条|实在|只是|但|我|也|就|都|的)*(?:不(?:是|算)硬(?:性)?(?:要求|条件|规定)|不是必须的?|可以?放宽|不强求|只?是偏好|能满足最好|(?:做不到|办不到|不满足|不能满足|满足不了|没法满足|达不到|留不了|选不了|不行)(?:这(?:点|个|条|项|个要求)|的话)?[我也都就]*(?:没关系|没事|没意见|能接受|接受|可以|行|算了?))$/
const split = /,(?!\d|就是)|[;。!?\n]|并且|同时|而且|(?:和|与|及|并|再|还|且|、)(?=保留|排除|避开|不要|锁定|尽量|最好|必须|务必)/
const ball = /^(?:keep|avoid)_(?:red|blue)$/
const intro = /^(?:请你?|麻烦|帮忙|帮我|帮着|给我|替我|我想要?|想要|生成|推荐|挑|选出?|配|来|做|凑|出|一共|总共|按|参考|参照|根据|最近|近|过去|开奖|号码|都要?|全都|均|也|还要|要|的|:)+/
type Fact = Rule & { source?: string }
type Context = { preferFirst?: boolean; preferLast?: boolean; selection?: Fact }

// Resolve only a stated number of balls from one preceding selection.
// The second predicate still supplies its own action, strength and scope.
function referredNumbers(clause: string, prior: Fact) {
  const color = prior.kind.endsWith('blue') ? '蓝' : '红'
  // A newly addressed group may supply its own action and numerals, with
  // only the colour inherited. Never use occurrence counts as ball IDs.
  if (/^(?:的|也|都|全|先|则|还|再)*(?:固定|锁定|定|保留|留|排除|选|用|避开)(?:为|在)?\d{1,2}(?:[、和]\d{1,2})*号?$/.test(clause)) {
    return color + '球' + clause.replace(/^(?:的|也|都|全|先|则|还|再)*/, '')
  }
  const mention = /(?:[这那]([一二两三四五六1-6])?[个颗枚](?:([红蓝])(?:球|号|色)?|球|号)?|它|该号|此号)/.exec(clause)
  if (!mention || periodCount(mention[1] ?? '一') !== prior.values.length) return clause
  const rest = clause.replace(mention[0], '').replace(/^还是/, '')
  if (/\d/.test(rest) || !/排除|避开|保留|留|要|带|选|用|放|剔除/.test(rest)) return clause
  const prefix = /[红蓝]/.test(rest) ? '' : (mention[2] ?? color) + '球'
  const resolved = clause.replace(mention[0], prior.values.join('、'))
    .replace(/^(?:还是|也|都|全|则|又|还|想|继续|同样|一样|得|请|要(?=留|带|保留|排除))*/, '')
  return prefix + resolved
}

// Only a separate heading can supply the colour to later ticket groups.
// A sentence boundary or an explicit colour ends that shared context.
function nextBlueTopic(text: string, initial: boolean, active: boolean) {
  const heading = /^(?:再|先|然后|接着)?(?:说|看|管|选|安排|关于|至于)?蓝[的球号色](?:方面|先安排|部分|如下|先选|:)?$/
  for (const [i, part] of text.split(/([,;。!?\n])/).entries()) {
    if ((i > 0 || initial) && heading.test(part)) active = true
    else if (/[红蓝;。!?\n]/.test(part)) active = false
  }
  return active
}

// Consume only complete constraints, retaining their original text for
// per-rule evidence checks. Unfamiliar clauses leave the question open.
function readConditions(text: string, blueTopic = false, context: Context = {}) {
  const rules: Fact[] = []
  let complete = true
  const parts = text.split(split)
  let last = parts.length - 1
  while (last > 0 && !parts[last]) last--
  for (const [index, source] of parts.entries()) {
    const linked = index === 0 && context.selection ? referredNumbers(source, context.selection) : source
    const clause = linked.replace(/上[一1]期|前[一1]期/g, '上期').replace(livePeriodPattern, '')
    const qualified = optionalTail.test(parts[index + 1] ?? '') ||
      (index === 0 && context.preferFirst) || (index === last && context.preferLast)
    const soft = preference.test(clause) || (!!qualified && !mandatory.test(clause))
    if (soft && mandatory.test(clause)) {
      complete = false
      continue
    }
    const clean = normalizeBallChoices(conditionalExclusions(clause)).replace(preference, '').replace(mandatory, '')
      .replace(/^([红蓝]球?)(?:都|全部|均)?得带(?=\d)/, '$1保留')
      .replace(/^(?:[2-5两二三四五]个|所有号码)(?=全都|统统|全部|都)/, '')
      .replace(/([红蓝])(?:色的?|号)球?/g, '$1球')
      .replace(/([红蓝]球)(?:里|中|先|都|全|全部|均)*(?:定为?|用|选|要有|保留|固定为?)(?=\d)/, '$1保留')
      .replace(/^([红蓝]球?)(?:全都|统统|全部|都)(?=不要|保留|带|排除|不选|避开|别带|别选)/, '$1')
      .replace(intro, '').replace(/(?:吧|谢谢|就好|就行)$/, '')
      .replace(/^(?:红球)?只(?:放|选|取|留|用|要)(?=[0-6零一二三四五六两][个颗枚][奇偶单双大小])/, '')
      .replace(/^红球的?([奇偶单双大小])(?:号|数)(?:得有|要有|有)([0-6零一二三四五六两])[个颗枚]$/, '$2个$1')
      .replace(/([红蓝]球?)别要(?=\d)/, '$1不要')
      .replace(/([红蓝]球?)就?(用|选|保留|取)(?:刚刚?|前面)(?:说|提到)的(?=\d)/, '$1$2')
      .replace(/^红球(?=[0-6零一二三四五六两][个颗枚]?[奇偶单双大小]|奇偶|大小|和值|跨度|全|[^红蓝]*连[号码])/, '')
      .replace(replacementBall, '$1球是$2')
      .replace(/([红蓝]球)(?:应该是|换成|改为|改成)/g, '$1是')
      .replace(/([红蓝]球?)(?:都|全|两两|彼此|相互)*(?:别|避免|不能|不要|不可|不许|不得)(?:有|再)?(?:撞车?|重样|雷同|重复|相同|一样|重合)$/, '$1不同')
      .replace(/(\d)号?(?:就|也)?(?:别|不要|不许|不能|不准)(?:放|选|用|带)(?:进去|进来|上)?$/, '$1不要')
      .replace(/(\d)号?(?:就|也)?(?:得|要)?(?:放|选|用|带)(?:进去|进来|上)?$/, '$1必选')
      .replace(/(?:不|别)(?:用|留|带)|不许(?:选|用|带)?|不能用|禁止(?:选|用)?/g, '不要')
      .replace(/锁住|保住|必选|必带|含有|多放(?:[一1]个)?|带上/g, '保留')
      .replace(/([红蓝]球?)([零〇一二两三四五六七八九十]+)(?=号?$)/, (_, color, digits) =>
        color + periodCount(digits.replace(/^[〇零]+/, '')))
      .replace(/(\d)号球?$/, '$1')
      .replace(/^(?:[一1][个颗枚])([奇偶单双大小])(?:数|号)?(?:也|都)不(?:要|留|选|取|用|带)$/, '0个$1数')
    if (!clean) continue
    if (blueTopic && index === 0 && !/[红蓝]/.test(source)) {
      const parity = clean.match(/^(?:选|用|要|给)?(?:[一1][个颗枚])?([奇偶单双])[数号]?$/)
      if (parity) {
        rules.push({ kind: 'blue_odd', values: [/[奇单]/.test(parity[1]) ? 1 : 0], soft, target: 0, source })
        continue
      }
    }
    const count = clean.match(/^([0-6零一二三四五六两])[个颗枚]([奇偶单双大小])(?:数|号|球)?$/)
    if (count) {
      const label = count[2], n = periodCount(count[1])
      rules.push({ kind: /[大小]/.test(label) ? 'small' : 'odd', values: [/[奇单小]/.test(label) ? n : 6 - n],
        soft, target: 0, source })
      continue
    }
    const token = parseSolveCondition(clean)
    if (typeof token === 'object' && token.length === clean.length) {
      const { kind, values } = token
      rules.push({ kind, values, soft, target: 0, source })
      continue
    }
    // The list parser also handles verb-final and linked clauses. Never
    // assign its implicit red default to a clause with no known colour.
    const parsed = ballClauses(clean)
    if (typeof parsed === 'string' || !/[红蓝]/.test(clean) || parsed.rest.trim()) {
      complete = false
      continue
    }
    for (const rule of parsed.rules) {
      const blue = rule.blue || !clean.includes('红')
      const kind = blue ? rule.exclude ? 'avoid_blue' : 'keep_blue' : rule.exclude ? 'avoid_red' : 'keep_red'
      rules.push({ kind, values: rule.values, soft, target: 0, source })
    }
  }
  return { rules, complete }
}

// A change without a colour requires a unique prior positive selection.
const replacement = /^(?:的|只|就)?(?:([红蓝])[色球号]?|把?它)?[改换][成为定选用](\d{1,2})号?$/
function revisedBall(source: string, changed: string, unified = unifiedEntry) {
  const next = changed.match(replacement)
  if (!next) return
  const tentative = source.match(tentativeBall) ?? (unified &&
    source.match(/^的?([红蓝])[色球号]?(?:原本|本来|起初|最初)(?:全都|都|均)?(?:定|固定|选|用|留)(?:为|在)?(\d{1,2})号?$/))
  const parsed = readConditions(tentative ? tentative[1] + '球保留' + tentative[2] : source)
  const [old] = parsed.rules
  if (!old || !['keep_red', 'keep_blue'].includes(old.kind)) return
  const limit = old.kind === 'keep_blue' ? 16 : 33
  if (!parsed.complete || parsed.rules.length !== 1 || old.soft || old.values.length !== 1 ||
      (next[1] && old.kind !== (next[1] === '蓝' ? 'keep_blue' : 'keep_red')) || old.values[0] === Number(next[2]) ||
      ![old.values[0], Number(next[2])].every(n => n >= 1 && n <= limit)) return
  return { old: { ...old, source }, next: { ...old, values: [Number(next[2])], source: changed } }
}

function revisedGroup(before: Segment, after: Segment, unified = unifiedEntry) {
  if (before.targets !== all && !after.targets.every(i => before.targets.includes(i))) return
  const prior = before.text.split(clauseEnd).filter((s, i, parts) => s || i === parts.length - 1)
  const prefix = prior.pop()
  if (prefix !== '' && !(unified && prefix && /^(?:只|仅|就)?[把将]$/.test(prefix))) return
  if (prior.length !== 1 && !(prior.length === 2 && (retraction.test(prior[1]) ||
      unified && /^(?:想了想|再想想|考虑了下|考虑了一下)$/.test(prior[1])))) return
  return revisedBall(prior[0], after.text.split(clauseEnd, 1)[0], unified)
}

// Follow the group being changed, not merely the last group mentioned.
// A disjoint sibling may intervene. Stop at the first overlapping subject
// or shared statement, so older choices never override newer instructions.
function nextGroup(segments: Segment[], index: number) {
  const { targets } = segments[index]
  for (let i = index + 1; i < segments.length; i++) {
    const candidate = segments[i]
    if (candidate.targets === all || targets === all || candidate.targets.some(t => targets.includes(t))) {
      return candidate
    }
  }
}

// Compare effective coverage, not array order, number of clauses or quotes.
// A list of required reds or exclusions is a conjunction. Allowed blue
// alternatives are a single choice and cannot be split into separate facts.
function coverage(rules: Fact[], size: number) {
  const result = new Map<string, Map<number, Set<string>>>()
  for (const { kind, values, soft, target, source } of rules) {
    let groups = [values]
    if (kind === 'keep_red' || kind === 'avoid_blue' || kind === 'avoid_red') groups = values.map(n => [n])
    if (kind === 'keep_blue') groups = [[...values].sort((a, b) => a - b)]
    if (kind === 'sum' || kind === 'span') {
      const [lo, hi] = kind === 'sum' ? [21, 183] : [5, 32]
      groups = [[Math.max(lo, values[0]), Math.min(hi, values[1])]]
    }
    for (const group of groups) {
      const key = [kind, soft, ...group].join('/')
      const destinations = result.get(key) ?? new Map<number, Set<string>>()
      for (let i = 1; i <= size; i++) {
        if (target && target !== i) continue
        const sources = destinations.get(i) ?? new Set<string>()
        if (source) sources.add(source)
        destinations.set(i, sources)
      }
      result.set(key, destinations)
    }
  }
  return result
}

const assignment = '请核对注数、注序和每条要求适用的范围。'
const colors = '请核对红蓝球号码，以及哪些要保留、哪些要排除。'
const strength = '请核对必须满足和尽量满足的区别。'
const sourceHint = '请核对每条要求引用的原话。'
const extra = '请检查是否多出了原话中没有的条件。'
type Coverage = ReturnType<typeof coverage>

function compareCoverage(expected: Coverage, actual: Coverage, exactTargets: boolean, sources = expected, line?: string) {
  for (const [key, destinations] of expected) {
    const got = actual.get(key)
    const [kind, soft, ...values] = key.split('/')
    const opposite = actual.get([kind, soft !== 'true', ...values].join('/'))
    for (const target of destinations.keys()) {
      const citations = got?.get(target)
      if (!citations) {
        if (opposite?.has(target)) return strength
        if (got) return assignment
        return ball.test(kind) ? colors : '请检查是否遗漏或改变了形态、数值或跨注要求。'
      }
      // Check the quotation paired with each rule, even if the global set
      // is correct. A shorter literal excerpt or a multi-clause quote is OK.
      const refs = [...sources.get(key)?.get(target) ?? []].filter(ref => !line || line.includes(ref))
      if (refs.length && [...citations].some(q => !refs.some(ref => q.includes(ref) || ref.includes(q)))) return sourceHint
    }
    if (exactTargets && got?.size !== destinations.size) return assignment
  }
}

// A single row can combine several numbers or apply to several tickets.
// Mark it for review if any of its actual obligations has no source fact.
export function reviewCoverage(spec: SolveSpec, evidence: string[], review: components['schemas']['PlanReview']) {
  const expected = coverage(review.facts.map(({ rule, quote }) => ({ ...rule, source: quote })), spec.count)
  const actual = coverage(spec.rules.map((rule, i) => ({ ...rule, source: evidence[i] })), spec.count)
  const mismatch = compareCoverage(expected, actual, review.complete)
  if (mismatch) return mismatch
  const focus = spec.rules.map(rule => {
    for (const [key, destinations] of coverage([rule], spec.count)) {
      const proven = expected.get(key)
      if (!proven || [...destinations.keys()].some(target => !proven.has(target))) return true
    }
    return false
  })
  return review.complete && focus.some(Boolean) ? extra : focus
}

export function scopeMismatch(line: string, spec: SolveSpec, evidence: string[],
  { known, reviewed }: { known?: SolveSpec; reviewed: boolean }) {
  const staged = scopeLine(line, reviewed)
  if (!staged) return assignment
  const scope = subjects(staged, spec.count)
  if (!scope || (scope.total != null && scope.total !== spec.count) || (known && known.count !== spec.count)) return assignment
  const facts: Fact[] = []
  // A local amendment leaves the original rule in force on the remaining
  // tickets. Keep the exact source so a quote of the amendment alone fails.
  const surviving: Fact[] = []
  const pool = freeBlues(line)
  if (pool) {
    const { values, source } = pool
    if (spec.count !== values.length || spec.rules.some(r =>
      r.kind === 'keep_blue' && (r.values.length !== values.length || r.values.some(n => !values.includes(n))) ||
      r.kind === 'avoid_blue' && r.values.some(n => values.includes(n)) ||
      r.kind === 'blue_odd' && values.some(n => n % 2 !== r.values[0]))) return colors
    facts.push({ kind: 'keep_blue', target: 0, soft: false, values, source },
      { kind: 'distinct_blue', target: 0, soft: false, values: [], source })
  }
  let complete = true, blueTopic = false
  const amendments = new Map<Segment, string>()
  let selection: Fact | undefined
  for (const [index, segment] of scope.segments.entries()) {
    const { targets } = segment
    // Once bound, the replacement itself is a known condition. Do not let
    // it mark the rest of an otherwise complete message as unverified.
    const change = reviewed && spec.count === 1 && itemRevision(segment.text)
    const text = change && unifiedEntry ? segment.text.replace(change.phrase, change.phrase[0])
      : segment.text.slice(amendments.get(segment)?.length ?? 0)
    const inheritBlue = blueTopic && scope.named.has(targets)
    if (reviewed) blueTopic = nextBlueTopic(text, index === 0, blueTopic)
    const next = scope.segments[index + 1]
    const previous = scope.segments[index - 1]
    const context: Context = {
      preferFirst: /(?:^|[,;。!?\n])(?:尽量|尽可能|优先|最好|希望)$/.test(previous?.text ?? ''),
      preferLast: next && targets.length === next.targets.length && targets.every(i => next.targets.includes(i)) &&
        optionalTail.test(next.text.split(clauseEnd, 1)[0]),
      selection,
    }
    selection = undefined
    const successor = reviewed && nextGroup(scope.segments, index)
    if (successor && successor.targets !== all) {
      const change = revisedGroup(segment, successor)
      if (change) {
        const { old, next: replacement } = change
        if (unifiedEntry && replacement.source) amendments.set(successor, replacement.source)
        if (spec.rules.some(r => r.kind === old.kind && r.values.includes(old.values[0]) &&
            (!r.target || successor.targets.includes(r.target)))) return colors
        const initial = targets === all ? Array.from({ length: spec.count }, (_, i) => i + 1) : targets
        for (const target of initial) if (!successor.targets.includes(target)) {
          const kept = { ...old, target }
          facts.push(kept)
          surviving.push(kept)
        }
        for (const target of successor.targets) facts.push({ ...replacement, target })
        if (next !== successor && /,$/.test(text)) selection = old
        continue
      }
    }
    // A newly stated collective requirement ends the preceding ticket's scope.
    let shared = text.search(/[,;。!！?\n](?:[红蓝](?:色球?|球|号)?|[2-5两二三四五]个|所有号码)(?:全都|统统|全部|都)/)
    // In the source-backed path a sentence ends a ticket's scope. A
    // condition in the next sentence needs its own subject to inherit it.
    const end = reviewed ? text.search(/[;。!?\n]/) : -1
    if (end >= 0 && (shared < 0 || end < shared)) shared = end
    if (shared >= 0 && text.slice(shared + 1)) {
      context.preferLast = optionalTail.test(text.slice(shared + 1).split(clauseEnd, 1)[0])
    }
    const individual = readConditions(shared < 0 ? text : text.slice(0, shared), inheritBlue, context)
    const common = readConditions(shared < 0 ? '' : text.slice(shared + 1))
    // A sentence boundary ends default scope, but a deliberate reference
    // in the next statement can still name the same unique ball(s).
    if (reviewed && individual.complete && individual.rules.length === 1 && ball.test(individual.rules[0].kind) &&
        /[,;。!?\n]$/.test(text) && (shared < 0 || shared === text.length - 1) &&
        targets !== all) selection = individual.rules[0]
    if (change) {
      const original = [...individual.rules, ...common.rules].find(r =>
        r.source === change.source && r.kind === change.kind && r.values.includes(change.from))
      if (!original) return colors
      original.values = original.values.map(n => n === change.from ? change.to : n)
      const positions = common.rules.includes(original) ? all : targets
      if (spec.rules.some(r => r.kind === change.kind && r.values.includes(change.from) &&
          (!r.target || positions === all || positions.includes(r.target)))) return colors
    } else if (reviewed && spec.count === 1) {
      const revised = singleRevision(text)
      if (revised) {
        const { old, next } = revised
        if (spec.rules.some(r => r.kind === old.kind && r.values.includes(old.values[0]))) return colors
        for (const group of [individual.rules, common.rules]) {
          const index = group.findIndex(r => r.source === old.source)
          if (index >= 0) group.splice(index, 1)
        }
        facts.push(next)
      }
    }
    for (const rule of individual.rules) {
      for (const target of relation(rule) ? all : targets) facts.push({ ...rule, target })
    }
    facts.push(...common.rules)
    complete &&= individual.complete && common.complete
  }

  const quotes = evidence.map(q => q.normalize('NFKC').replace(/(\d)\s+(?=\d)/g, '$1、').replace(/\s/g, ''))
  const actual = coverage(spec.rules.map((rule, i) => ({ ...rule, source: quotes[i] })), spec.count)
  const sources = coverage(facts, spec.count)
  const expected = known ? coverage(known.rules, spec.count) : sources
  const mismatch = compareCoverage(expected, actual, true, sources, line)
  if (mismatch) return mismatch
  // Unknown language elsewhere cannot justify adding a rule by citing
  // just a fully understood clause. Leave broader excerpts for review.
  const explicit = new Set(facts.map(rule => rule.source))
  for (const [key, destinations] of actual) {
    if (expected.has(key)) continue
    if (known || complete || [...destinations.values()].some(refs => [...refs].some(q => explicit.has(q)))) {
      return extra
    }
  }

  for (const [i, rule] of spec.rules.entries()) {
    if (relation(rule)) continue
    const source = subjects(quotes[i], spec.count, true)
    if (!source) return assignment
    const positions = source.segments.flatMap(p => p.targets === all ? [] : p.targets)
    if (positions.length && rule.target && !positions.includes(rule.target) &&
      !surviving.some(fact => fact.target === rule.target && fact.kind === rule.kind && fact.soft === rule.soft &&
        fact.values.length === 1 && rule.values.length === 1 && fact.values[0] === rule.values[0] &&
        fact.source && quotes[i].includes(fact.source))) return assignment
    if (staged !== line && !positions.length) {
      const recipients = quotedStage(line, quotes[i])
      if (recipients && !recipients.includes(rule.target)) return assignment
    }
    const body = source.segments.map(p => p.text).join(' ')
    if (!ball.test(rule.kind)) {
      if (reviewed && !quotedMeasure(rule, body)) return '请核对形态、区间和分区数量。'
      continue
    }
    // A scope index, sample size or statistical quantity cannot by itself
    // justify a ball. Unfamiliar words still go to the review screen.
    const numbers = body.replace(/[\d零〇一二两三四五六七八九十]+(?:期|次|回|个|颗|枚|区|连号)/g, ' ')
      .match(/\d+|[零〇一二两三四五六七八九十]+/g) ?? []
    if (rule.values.some(value => !numbers.some(n => periodCount(n.replace(/^[〇零]+/, '')) === value))) return colors
  }
}
