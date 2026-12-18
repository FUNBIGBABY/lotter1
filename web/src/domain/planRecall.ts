import type { components } from '../data/api.generated'
import { periodCount } from './assistantQuestion'
import { samePlan } from './planIdentity'
import type { Ticket } from './tickets'

export type Plan = components['schemas']['PlanIdentity']

export type RecallItem = {
  group?: number
  plan: Plan
  tickets: Ticket[]
  issue: string
  generation: number
  from: string
  to: string
  sampleSize?: number
  avoidPrevious: boolean
  restricted: boolean
  label: string
  answer: string
}

type Detail = { position?: number; field: 'blue' | 'red' | 'ticket' | 'answer' }
export type RecallResult =
  | { kind: 'match'; item: RecallItem } & Detail
  | { kind: 'choices'; items: RecallItem[] } & Detail
  | { kind: 'notice'; message: string }
export type RecallQuery = Detail & {
  group?: number | 'recent' | 'previous' | 'any'
  revision?: number | 'original' | 'parent' | 'latest'
  avoidPrevious?: boolean
  sampleSize?: number
  issue?: string
  notice?: string
}

const noPrompt = '本机没有保存提问原文，无法还原你的原话。可以回看这段对话里的方案和答复。'
const invalid = '请一次指定一组、一注和一个版本，序号从 1 开始。'
const unavailable = '当前对话没有找到对应的方案，请核对组号或打开原来的会话。'
const restricted = '相关方案使用了偏好，不能通过会话记忆找回。请查看原答复或明确指定其他组。'
const notice = (message: string): RecallResult => ({ kind: 'notice', message })

// Recognize only read-only requests. Unconsumed words keep the original route
// for edits, comparisons, explanations, saved tickets and new selections.
export function parseRecall(text: string): RecallQuery | undefined {
  let line = text.normalize('NFKC').replace(/[\s,。!?;:·]/g, '')
    .replace(/上[一1]次/g, '上次').replace(/([红蓝])色球/g, '$1球')
  if (!line) return
  if (/原话|提问原文|我的原文|我(?:刚才|刚刚|之前|上次)?(?:问|说|输入|发)(?:了|的|过)?(?:是)?(?:什么|啥)/.test(line)) {
    return { field: 'ticket', notice: noPrompt }
  }
  const query: RecallQuery = { field: 'ticket' }
  let target = false
  function number(value: string) {
    const n = periodCount(value)
    if (!Number.isSafeInteger(n) || n < 1) query.notice = invalid
    return n
  }
  function setGroup(value: RecallQuery['group']) {
    if (query.group !== undefined && query.group !== value) query.notice = invalid
    query.group = value
    target = true
  }
  function setRevision(value: RecallQuery['revision']) {
    if (query.revision !== undefined && query.revision !== value) query.notice = invalid
    query.revision = value
    target = true
  }
  line = line.replace(/第([+负.\d零一二三四五六七八九十百千两-]+)个?(组|套|方案|注|版(?:本)?|期)/g, (_, value, unit) => {
    if (unit === '期') {
      if (query.issue || !/^\d{7}$/.test(value)) query.notice = invalid
      query.issue = value
    } else if (unit === '注') {
      if (query.position !== undefined) query.notice = invalid
      query.position = number(value)
      target = true
    } else if (unit.startsWith('版')) setRevision(number(value))
    else setGroup(number(value))
    return ''
  }).replace(/方案#?(\d+)/g, (_, value) => {
    setGroup(number(value))
    return ''
  }).replace(/(?:参考|根据|按照?|用)?(?:最近|近|过去)([\d零一二三四五六七八九十百两]+)期/g, (_, value) => {
    if (query.sampleSize !== undefined) query.notice = invalid
    query.sampleSize = number(value)
    return ''
  }).replace(/(?:避开|排除|跳过)(?:了)?上[一1]?期(?:号码)?/g, () => {
    query.avoidPrevious = true
    return ''
  })

  // “修改之前” follows the actual parent. A branch can skip revisions.
  const firstGroup = /(?:最开始|最早|最初|刚开始)的?那?[一1]?(?:组|套|个?方案)/.test(line)
  line = line.replace(/(?:修改|改动|改号|改|换号|换球|换)之?前|(?:上|前)(?:一|1)?个?版(?:本)?|旧版(?:本)?/g, () => {
    setRevision('parent')
    return ''
  }).replace(/最开始|最早|最初|刚开始/g, () => {
    if (firstGroup) setGroup(1)
    setRevision('original')
    return ''
  }).replace(/原来|原先|原始|原本|原版(?:本)?|初版|初始|第一稿/g, () => {
    setRevision('original')
    return ''
  }).replace(/(?:最新|最后[一1]?|当前)(?:的)?(?:版(?:本)?|一版)|修改后|改后/g, () => {
    setRevision('latest')
    return ''
  }).replace(/(?:上|前)[一1]?[组套]/g, () => {
    setGroup('previous')
    return ''
  })
  if (/^最新[呢吗]?$/.test(line)) setRevision('latest')
  const recent = /刚才|刚刚|上次|上一?注|最新|最后|最近/.test(line) && query.revision !== 'latest'
  const vague = /之前|以前|先前|过去|当时/.test(line)
  const noun = /(?:这|那|最后|上)[一1]?[组注套]|方案|号码|球码|红球|蓝球|答复|回复|回答|版本/.test(line)
  const lookup = /找回|找出|回看|查看|调出|再看|翻出/.test(line)
  if (!target && !(noun && (lookup || recent || vague || /[这那][一1]?[注组套]/.test(line)))) return
  if (query.group === undefined) {
    if (recent) query.group = 'recent'
    else if (vague || /那[一1]?[组注套]|那个方案/.test(line) || query.avoidPrevious || query.sampleSize || query.issue) {
      query.group = 'any'
    }
  }
  if (/答复|回复|回答/.test(line)) query.field = 'answer'
  else if (/蓝/.test(line) !== /红/.test(line)) query.field = /蓝/.test(line) ? 'blue' : 'red'
  const residual = line
    .replace(/刚才|刚刚|上次|上一?注|最新|最后|最近|之前|以前|先前|过去|当时|当前|现在/g, '')
    .replace(/(?:这|那)?[一1]?[组套注]|(?:这|那)?[一1]?个方案|方案|版本|号码|球码|[红蓝]球?|答复|回复|回答/g, '')
    .replace(/生成的|选的|挑的|推荐的|选了|给出|给过|给的|找回|找出来?|看一看|看一下|查一下|查看|回看|调出来?|翻出来?|显示|列出|告诉|发给|给|看看?|发|找|查|出来/g, '')
    .replace(/有哪些|有什么|哪些|多少|什么|啥|哪几[个颗]?|哪个|几号?|原|是|分别|都|还有|请问|请|可以|能否|能|不能|帮|麻烦|想|让我|把|下|再|一次|一[下遍]|里|中|的|我|你|呢|吗|呀|啊|吧|了|谢谢/g, '')
  if (residual) return
  // This index contains delivered plans, never intervening analysis-only replies.
  if (query.field === 'answer' && !target && !/组|注|方案|版本/.test(line)) {
    query.notice = '请指定要回看的方案，例如「第 1 组的答复」。'
  }
  return query
}

// Input is one complete conversation in delivery order. Set numbers follow
// creation order. Edits update a set without moving it or consuming a number.
export function recallPlans(query: RecallQuery, items: readonly RecallItem[], selected?: RecallItem | null): RecallResult {
  if (query.notice) return notice(query.notice)
  if (selected === null && typeof query.group !== 'number') return notice('已取消引用，请明确指定要查看的第几组。')
  const focus = selected && items.find(item => samePlan(item.plan, selected.plan))
  if (selected && !focus) return notice(unavailable)
  const current = focus ?? items.at(-1)
  if (!current) return notice(unavailable)
  const groups = new Map<string, RecallItem[]>()
  for (const item of items) {
    const id = item.plan.set_id
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id)!.push(item)
  }
  const ids = [...groups.keys()]
  const matches = (item: RecallItem) => (!query.avoidPrevious || item.avoidPrevious) &&
    (!query.sampleSize || item.sampleSize === query.sampleSize) && (!query.issue || item.issue === query.issue)
  const { group, revision, field, position } = query
  let sources: RecallItem[]
  if (group === 'any') {
    const latest = new Map<string, RecallItem>()
    for (const item of items) {
      if (!matches(item)) continue
      latest.delete(item.plan.set_id)
      latest.set(item.plan.set_id, item)
    }
    sources = focus && matches(focus) ? [focus] : [...latest.values()].reverse()
  } else if (typeof group === 'number' || group === 'previous') {
    const index = group === 'previous' ? ids.indexOf(current.plan.set_id) - 1 :
      ids.findIndex((id, i) => (groups.get(id)![0].group ?? i + 1) === group)
    const row = groups.get(ids[index])?.at(-1)
    sources = row ? [row] : []
  } else sources = [group === 'recent' ? items.at(-1)! : current]
  if (!sources.length) return notice(unavailable)

  const candidates: RecallItem[] = []
  let resolvedPosition: number | undefined
  for (const source of sources) {
    if (source.restricted) return notice(restricted)
    const versions = groups.get(source.plan.set_id)!
    const requested = revision === 'parent' ? source.plan.parent_revision : revision === 'original' ? 1 : revision
    const item = requested === undefined ? source : requested === 'latest' ? versions.at(-1)
      : versions.find(row => row.plan.revision === requested)
    if (!item || !matches(item)) continue
    let index = position
    if (position !== undefined) {
      // Resolve a relative lookup against the same ticket, even if rows moved.
      if (typeof revision === 'string') {
        index = item.plan.ticket_ids.indexOf(source.plan.ticket_ids[position - 1]) + 1
      }
      if (!index || index > item.tickets.length) continue
    }
    if (item.restricted) return notice(restricted)
    if (resolvedPosition !== undefined && resolvedPosition !== index) return notice('各组顺序不同，请先指定第几组。')
    resolvedPosition = index
    candidates.push(item)
    if (candidates.length === 3) break
  }
  if (!candidates.length) {
    if (revision === 'parent') return notice('这组没有可回看的修改前版本。')
    if (revision !== undefined) return notice('没有找到指定版本或对应的注，请核对组号、注号和版本。')
    return notice(position ? '没有找到第 ' + position + ' 注，请核对组号和注号。' : unavailable)
  }
  if (focus && !candidates.includes(focus) &&
      (focus.plan.set_id !== candidates[0].plan.set_id || typeof revision === 'number' || group === 'recent')) {
    if (focus.restricted) return notice(restricted)
    if (resolvedPosition && resolvedPosition > focus.tickets.length) return notice('点选的方案没有这一注，请取消引用或重新选择。')
    candidates.unshift(focus)
  }
  return candidates.length === 1 ? { kind: 'match', item: candidates[0], position: resolvedPosition, field }
    : { kind: 'choices', items: candidates.slice(0, 3), position: resolvedPosition, field }
}
