import { useCallback, useLayoutEffect, useState } from 'react'
import { newId, validDraft } from '../domain/book'
import { apply, createHistory, type Draft, type History, type Mode } from '../domain/picker'
import type { Color } from '../domain/chart'
import { ticketKey, type Ticket } from '../domain/tickets'

type Row = { id: string; history: History; usedTemporaryMemory: boolean }
type Stack = { scope: string; selected: string | null; rows: Row[]; ordinary?: Stack }

function emptyStack(scope: string): Stack {
  return { scope, selected: null, rows: [] }
}

export function useCandidateRows(scope: string, main: History, saveMain: (next: History) => void,
  blocked: boolean, notify: (message: string) => void) {
  const [stack, setStack] = useState(() => emptyStack(scope))
  // Ignore stale rows on the very first render of a new publication.
  const current = stack.scope === scope ? stack : emptyStack(scope)
  useLayoutEffect(() => {
    if (stack.scope !== scope) setStack(emptyStack(scope))
  }, [scope, stack.scope])
  const { rows } = current
  const index = rows.findIndex(row => row.id === current.selected)
  const selected = rows[index]
  const active = selected?.id ?? null

  function focus(id: string | null) {
    if (blocked) return
    setStack({ ...current, selected: id })
  }

  function update(id: string | null, history: History) {
    if (blocked) return
    if (!id) {
      if (active) focus(null)
      if (main !== history) saveMain(history)
    } else {
      setStack({ ...current, selected: id, rows: rows.map(row => row.id === id ? { ...row, history } : row) })
    }
  }

  function choose(id: string | null, color: Color, n: number, mode: Mode) {
    if (blocked) return
    const history = id ? rows.find(row => row.id === id)?.history : main
    if (!history) return
    const result = apply(history, { type: 'ball', color, n, mode })
    notify(result.error ?? '')
    update(id, result.history)
  }

  function remove(id: string) {
    setStack(previous => ({
      ...previous, rows: previous.rows.filter(row => row.id !== id),
      selected: previous.selected === id ? null : previous.selected,
    }))
  }

  function place(ticket: Ticket, rules: Draft, usedTemporaryMemory = false): string {
    if (blocked || !scope) return '请先核实当前期次和保存状态。'
    const key = ticketKey(ticket)
    const candidate: Draft = { pick: ticket, origin: 'ai', locked: rules.locked, excluded: rules.excluded }
    if (!key || !validDraft(candidate)) return '组合与本次规则冲突，请重新生成。'
    // Reopening a card should locate its existing row, never append another copy.
    if (!current.ordinary && main.present.origin === 'ai' && ticketKey(main.present.pick) === key) {
      focus(null)
      return ''
    }
    const match = rows.find(row => ticketKey(row.history.present.pick) === key)
    if (match) {
      focus(match.id)
      return ''
    }
    const { pick, excluded } = main.present
    if (!current.ordinary && !pick.reds.length && !pick.blue) {
      const combined = { ...candidate, excluded: {
        reds: unite(excluded.reds, rules.excluded.reds), blues: unite(excluded.blues, rules.excluded.blues),
      } }
      if (!validDraft(combined)) return '与主行的排除号码冲突，请核实规则后重新生成。'
      update(null, { present: combined, past: [...main.past.slice(-99), main.present], future: [] })
    } else {
      const id = newId()
      const history = { ...createHistory(), present: candidate }
      setStack({ ...current, selected: id, rows: [...rows, { id, history, usedTemporaryMemory }] })
    }
    return ''
  }

  // Keep the main draft intact. Validate the entire group before adding any
  // rows, then focus the first new one (or its existing copy on a repeat).
  function placeBatch(tickets: readonly Ticket[], rules: Draft, usedTemporaryMemory: boolean): string {
    if (blocked || !scope) return '请先核实当前期次和保存状态。'
    const existing = new Map(rows.map(row => [ticketKey(row.history.present.pick), row.id]))
    const added: Row[] = []
    let first: string | undefined
    const mainKey = current.ordinary ? null : ticketKey(main.present.pick)
    for (const ticket of tickets) {
      const key = ticketKey(ticket)
      const present: Draft = { pick: ticket, origin: 'ai', locked: rules.locked, excluded: rules.excluded }
      if (!key || !validDraft(present)) return '组合与本次规则冲突，请重新生成。'
      if (key === mainKey) continue
      const match = existing.get(key)
      if (match) {
        first ??= match
        continue
      }
      const id = newId()
      added.push({ id, history: { ...createHistory(), present }, usedTemporaryMemory })
      existing.set(key, id)
    }
    setStack({ ...current, selected: added[0]?.id ?? first ?? null, rows: [...rows, ...added] })
    return ''
  }

  // Temporary cards must never become a synced main draft, even on an empty sheet.
  function switchTemporary(enabled: boolean) {
    if (enabled && !current.ordinary) setStack({ ...emptyStack(scope), ordinary: current })
    if (!enabled && current.ordinary) setStack(current.ordinary)
  }

  const clearReadOnlyRows = useCallback(() => {
    setStack(previous => {
      if (!previous.ordinary) return previous
      const rows = previous.rows.filter(row => !row.usedTemporaryMemory)
      return { ...previous, rows, selected: rows.some(row => row.id === previous.selected) ? previous.selected : null }
    })
  }, [])

  return {
    active, activeReadOnly: !!selected?.usedTemporaryMemory,
    main: main.present, history: selected?.history ?? main, switchTemporary, clearReadOnlyRows,
    candidates: rows.map(row => ({ id: row.id, draft: row.history.present })),
    label: active ? 'AI 选号 ' + (index + 1) : main.present.origin === 'ai' ? '本期选号 · AI' : '本期选号',
    change: (history: History) => update(active, history), choose, focus, remove, place, placeBatch,
  }
}

function unite(left: readonly number[], right: readonly number[]) {
  return [...new Set([...left, ...right])].sort((a, b) => a - b)
}
