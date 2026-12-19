import { useLayoutEffect, useRef, useState } from 'react'
import { BookOpen, Reply } from 'lucide-react'
import { AccountError } from '../data/accountRequest'
import { assistantContext, editEvidence } from '../domain/assistantContext'
import { digits } from '../domain/chart'
import { groupNumbers, samePlan, validPlan } from '../domain/planIdentity'
import { parseRecall, recallPlans, type RecallItem, type RecallResult } from '../domain/planRecall'
import type { Reference } from '../domain/assistantFollow'
import type { Turn } from './AssistantChat'
import { Numbers } from './Numbers'
import './planReview.css'

export type ReadPlans = (signal: AbortSignal) => Promise<Turn[]>
type RecordItem = RecallItem & { group: number; turn: Turn }
type Result = Exclude<RecallResult, { kind: 'notice' }>
type Review = { question: string; result: Result; records: RecordItem[] }

// Keep duplicate tickets in distinct groups. Match edits by lineage only,
// even when two generations happened to return the same six reds and blue.
export function planRecords(turns: readonly Turn[], issue: string, generation: number) {
  const groups = groupNumbers(turns)
  const { available } = assistantContext(turns, issue, generation)
  const seen = new Map<string, { revisions: Set<number>; tickets: string[] }>()
  const identities = new Set<string>()
  const records: RecordItem[] = []
  for (const turn of turns) {
    const { plan, ticket, tickets, bounds } = turn
    if (!ticket && !tickets) continue
    const picks = ticket ? [ticket] : tickets!
    if (!plan || !validPlan(plan, picks.length)) throw new AccountError('方案编号缺失，请更新服务后重新打开对话。')
    const group = seen.get(plan.set_id)
    if (group ? group.revisions.has(plan.revision) || plan.parent_revision === null ||
        !group.revisions.has(plan.parent_revision) || group.tickets.length !== picks.length ||
        plan.ticket_ids.some((id, i) => id !== group.tickets[i]) :
      plan.parent_revision !== null || [plan.set_id, ...plan.ticket_ids].some(id => identities.has(id))) {
      throw new AccountError('方案版本不完整，请重新打开对话。')
    }
    if (group) group.revisions.add(plan.revision)
    else {
      seen.set(plan.set_id, { revisions: new Set([1]), tickets: plan.ticket_ids })
      for (const id of [plan.set_id, ...plan.ticket_ids]) identities.add(id)
    }
    // A later revision may be on a different page from its original. Preserve
    // only the frozen rule evidence when discarding the unselected pages.
    const evidence = turn.reference && !turn.solveResult && editEvidence(available.get(turn.reference))
    records.push({
      turn: evidence ? { ...turn, conditionEvidence: evidence } : turn,
      plan, group: groups.get(plan.set_id)!, tickets: picks, answer: turn.answer,
      issue: turn.archived?.issue ?? issue, generation: turn.archived?.generation ?? generation,
      from: bounds?.from ?? turn.range.split(' – ')[0], to: bounds?.to ?? turn.range.split(' – ').at(-1)!,
      sampleSize: turn.statistics?.sample_size, label: turn.range,
      restricted: !!turn.memory, avoidPrevious: turn.toolResult?.task === 'avoid_previous' ||
        !!turn.solveResult?.spec.rules.some((rule, i) => rule.kind === 'avoid_previous' && turn.solveResult!.met[i]),
    })
  }
  return records
}

type Context = {
  enabled: boolean; issue: string; generation: number; text: string; selected?: Reference | null
  turns: Turn[]; readPlans?: ReadPlans; notify: (message: string) => void
  accept: (question: string) => void; select: (turn: Turn) => void
}

export function usePlanReview(ctx: Context) {
  const query = ctx.enabled ? parseRecall(ctx.text) : undefined
  const [review, setReview] = useState<Review>()
  const [busy, setBusy] = useState(false)
  const reader = useRef<AbortController | null>(null)
  function dismiss() {
    reader.current?.abort()
    reader.current = null
    setBusy(false)
    setReview(undefined)
  }
  useLayoutEffect(() => () => reader.current?.abort(), [])
  async function find(choice?: RecallItem) {
    const question = choice ? review?.question : ctx.text.trim()
    const lookup = choice && question ? parseRecall(question) : query
    if (!lookup || !question || reader.current) return
    if (lookup.notice) {
      setReview(undefined)
      return ctx.notify(lookup.notice)
    }
    if (!choice && !ctx.selected && typeof lookup.group !== 'number' &&
        [...ctx.turns].reverse().find(t => t.ticket || t.tickets)?.localRank) {
      setReview(undefined)
      return ctx.notify('刚才的本机频次取号没有会话组号，请查看原卡，或指定要回看的第几组。')
    }
    const controller = new AbortController()
    reader.current = controller
    setBusy(true)
    setReview(undefined)
    ctx.notify('正在本机查找这段对话…')
    const timer = window.setTimeout(() => controller.abort(), 15000)
    try {
      // Ordinary history is rechecked against the current session, including
      // on a second click. Temporary history never requests ordinary pages.
      const turns = ctx.readPlans ? await ctx.readPlans(controller.signal) : ctx.turns.filter(t => !t.localRank)
      controller.signal.throwIfAborted()
      const records = planRecords(turns, ctx.issue, ctx.generation)
      const target = choice?.plan ?? ctx.selected?.plan
      const selected = target ? records.find(r => samePlan(r.plan, target)) : ctx.selected === null ? null : undefined
      if (target && !selected) return ctx.notify('原方案已失效，请重新选择。')
      let result: RecallResult
      if (choice && selected && review?.result.kind === 'choices') {
        const { field, position } = review.result
        if (selected.restricted || (position && !selected.tickets[position - 1])) return ctx.notify('这组没有可回看的目标注。')
        result = { kind: 'match', item: selected, field, position }
      } else {
        result = recallPlans(lookup, records, selected)
      }
      if (result.kind === 'notice') return ctx.notify(result.message)
      if (!choice) ctx.accept(question)
      ctx.notify('')
      // Discard the other pages and all unselected signed cards.
      const shown = result.kind === 'match' ? [result.item] : result.items
      setReview({ question, result, records: records.filter(record => shown.includes(record)) })
    } catch (error) {
      if (reader.current === controller) ctx.notify(error instanceof AccountError ? error.message : '未能核实本机会话，请重新打开后再试。')
    } finally {
      window.clearTimeout(timer)
      if (reader.current === controller) {
        reader.current = null
        setBusy(false)
      }
    }
  }
  return { query, busy, find, dismiss, card: review && <PlanReview review={review} choose={find}
    issue={ctx.issue} generation={ctx.generation} select={turn => { dismiss(); ctx.select(turn) }} /> }
}

function PlanReview({ review, choose, issue, generation, select }: {
  review: Review; choose: (item: RecallItem) => void; issue: string; generation: number; select: (turn: Turn) => void
}) {
  const { result, records, question } = review
  const { field, position } = result
  const selected = result.kind === 'match' ? records.find(r => r === result.item) : undefined
  const current = selected?.issue === issue && selected.generation === generation
  const title = (r: RecordItem) => '第 ' + r.group + ' 组 · 第 ' + r.plan.revision + ' 版'
  return <article className="chat-turn plan-review">
    <div className="chat-user">{question}</div>
    <div className="chat-reply">
      <div className="chat-meta"><BookOpen size={15} />本机回看 · 不计费</div>
      {result.kind === 'choices' && <>
        <p>你想看哪一组？也可以直接输入组号、注号和版本。</p>
        {result.items.map(item => {
          const r = records.find(entry => entry === item)
          if (!r || r.restricted) return null
          return <button className="plan-choice" key={r.plan.set_id + '/' + r.plan.revision} onClick={() => choose(r)}>
            <strong>{title(r)} · {r.tickets.length} 注</strong>
            <span>第 {r.issue} 期{r.avoidPrevious && ' · 避开上期'} · {r.sampleSize} 期样本</span>
          </button>
        })}
      </>}
      {selected && !selected.restricted && <>
        <div className="plan-version">{title(selected)}{position && ' · 第 ' + position + ' 注'}</div>
        {selected.tickets.map((ticket, index) => {
          if (position && position !== index + 1) return null
          return <div key={selected.plan.ticket_ids[index]} className="plan-numbers">
            {!position && selected.tickets.length > 1 && <span>第 {index + 1} 注</span>}
            {field === 'blue' ? <strong>蓝球 {digits(ticket.blue)}</strong> :
              field === 'red' ? <strong>红球 {ticket.reds.map(digits).join(' ')}</strong> : <Numbers pick={ticket} />}
          </div>
        })}
        {field === 'answer' && <p>{selected.answer}</p>}
        <p>第 {selected.issue} 期 · {selected.from} – {selected.to}{selected.avoidPrevious && ' · 避开上期'}</p>
        <p>{current ? '仅回看，当前试选和引用未变。' : '原期记录，仅供查看。'}</p>
        {current && selected.turn.reference?.candidate && <button className="plan-continue" onClick={() => select(selected.turn)}>
          <Reply size={14} />以这版继续
        </button>}
      </>}
    </div>
  </article>
}
