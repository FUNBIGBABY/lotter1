import { useLayoutEffect, useRef, useState } from 'react'
import { AccountError } from '../data/accountRequest'
import { parsePlanChange, type PlanChange } from '../domain/planChange'
import type { Draft } from '../domain/picker'
import { previewChange } from '../domain/planPreview'
import { planRecords, type ReadPlans } from './PlanReview'
import { BatchEditor, PlanChanges } from './PlanChanges'
import type { Turn } from './AssistantChat'
import { resolveChange, sameBatch, temporaryChange, type BatchPreview } from './batchVersions'

export type Revise = (preview: BatchPreview, draft: Draft, signal: AbortSignal) => Promise<Turn>

type Context = {
  enabled: boolean; open: boolean; issue: string; generation: number; temporary: boolean
  draft: Draft; revision: { current: number }; blocked: boolean; text: string; hasQuote: boolean
  turns: Turn[]; readPlans?: ReadPlans; revise?: Revise
  notify: (message: string) => void; start: () => void
  accept: (turn: Turn, question?: string) => void
}

type Pending = { preview: BatchPreview; stamp: number; question?: string }
const stale = '方案、期次或试选已变化，请重新预览。'

export function useBatchVersions(ctx: Context) {
  const query = ctx.enabled ? parsePlanChange(ctx.text) : undefined
  const [editor, setEditor] = useState<Turn>()
  const [pending, setPending] = useState<Pending>()
  const [busy, setBusy] = useState(false)
  const request = useRef<AbortController | null>(null)
  const writing = useRef(false)
  function dismiss() {
    if (writing.current) return
    request.current?.abort('discard-preview')
    setEditor(undefined)
    setPending(undefined)
  }
  useLayoutEffect(() => () => request.current?.abort(), [])
  useLayoutEffect(() => {
    if (!ctx.open || pending && ctx.revision.current !== pending.stamp) dismiss()
  }, [ctx.open, ctx.issue, ctx.generation, ctx.draft, pending, ctx.revision])

  async function run(operation: (signal: AbortSignal) => Promise<void>, write = false) {
    if (request.current || ctx.blocked) return
    const controller = new AbortController()
    request.current = controller
    writing.current = write
    setBusy(true)
    ctx.start()
    ctx.notify('')
    const timer = window.setTimeout(() => controller.abort(), 15000)
    try {
      await operation(controller.signal)
    } catch (error) {
      if (controller.signal.reason === 'discard-preview') return
      setPending(undefined)
      ctx.notify(error instanceof AccountError ? error.message : '未能核实版本，请重新打开会话查看结果。')
    } finally {
      clearTimeout(timer)
      request.current = null
      writing.current = false
      setBusy(false)
    }
  }

  function open(change: PlanChange, clicked?: Turn) {
    if (request.current || ctx.blocked) return
    setPending(undefined)
    if (change.notice) return ctx.notify(change.notice)
    if (!clicked && ctx.hasQuote) return ctx.notify('请先取消单注引用，再选择多注方案。')
    if (!clicked && change.group == null && [...ctx.turns].reverse().find(t => t.ticket || t.tickets)?.localRank) {
      return ctx.notify('刚才的本机频次取号没有组号，请指定多注方案的组号。')
    }
    const stamp = ctx.revision.current
    void run(async signal => {
      const turns = ctx.temporary ? ctx.turns.filter(t => !t.localRank) : await ctx.readPlans?.(signal) ?? []
      signal.throwIfAborted()
      if (ctx.revision.current !== stamp) return ctx.notify(stale)
      const records = planRecords(turns, ctx.issue, ctx.generation)
      const preview = resolveChange(records, change, ctx.draft, ctx.issue, ctx.generation, clicked)
      if (typeof preview === 'string') return ctx.notify(preview)
      setEditor(undefined)
      setPending({ preview, stamp, question: clicked ? undefined : ctx.text })
    })
  }

  function confirm() {
    if (!pending || pending.preview.change.kind === 'compare') return
    const { preview, stamp, question } = pending
    const { source, target, change, tickets } = preview
    void run(async signal => {
      const next = previewChange(source, change, ctx.draft, target)
      if (ctx.revision.current !== stamp || typeof next === 'string' || !sameBatch(next, tickets)) {
        setPending(undefined)
        return ctx.notify(stale)
      }
      const turn = ctx.temporary ? temporaryChange(preview) : await ctx.revise?.(preview, ctx.draft, signal)
      signal.throwIfAborted()
      setPending(undefined)
      if (!turn || ctx.revision.current !== stamp) return ctx.notify('请重新打开会话核对已提交的版本。')
      ctx.accept(turn, question)
    }, true)
  }

  function action(kind: PlanChange['kind'], turn: Turn) {
    if (ctx.blocked || request.current) return
    ctx.start()
    ctx.notify('')
    setPending(undefined)
    setEditor(undefined)
    if (kind === 'edit') setEditor(turn)
    else open({ kind }, turn)
  }
  const card = pending
    ? <PlanChanges {...pending.preview} mode={pending.preview.change.kind} busy={busy || ctx.blocked}
        onCancel={dismiss} onConfirm={confirm} />
    : editor && <BatchEditor key={editor.plan!.set_id + editor.plan!.revision} turn={editor} busy={busy || ctx.blocked}
        onCancel={dismiss} onPreview={change => open(change, editor)} />
  return { query, busy, card, dismiss, action, open }
}
