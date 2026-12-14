import { useEffect, useRef, useState, type ReactNode } from 'react'
import { BookConflictError, copyPastDraft as transferDraft, readBook, writeBook } from '../data/bookStore'
import { checkSheetWindow, IssueWriteError } from '../data/drawApi'
import type { DrawDataset } from '../data/draws'
import { emptyBook, hasDraft, newId, saveCandidate, saveEntry, saveFavorite, type Book, type Entry } from '../domain/book'
import type { Ticket } from '../domain/tickets'
import { createHistory, type Draft, type History } from '../domain/picker'
import type { IssueSession } from './LiveDraws'

type Scope = 'sheet' | 'favorites'
type Status = 'loading' | 'ready' | 'saving' | 'saved' | 'failed' | 'conflict'
type Removal = { scope: 'sheet'; picks: Book['picks'] } | { scope: 'favorites'; favorites: Book['favorites'] }

function restoreHistory(book: Book): History {
  const history = createHistory()
  if (book.draft) history.present = book.draft
  return history
}

export function useBook(dataset: DrawDataset, session?: IssueSession) {
  const code = dataset.next.code
  const [book, setBook] = useState(() => emptyBook(code))
  const [history, setHistory] = useState(() => createHistory())
  const [status, setStatus] = useState<Status>('loading')
  const [busy, setBusy] = useState(false)
  const [issueError, setIssueError] = useState('')
  const [removal, setRemoval] = useState<Removal | null>(null)
  const [other, setOther] = useState<Book | null>(null)
  const committed = useRef<Book | null>(null)
  const queue = useRef(Promise.resolve(true))
  const [dirty, setDirty] = useState(false)
  const blocked = busy || status === 'loading'
  const warning = status === 'conflict' || status === 'failed'
  const readonly = !!session?.readonly
  const locked = !!session?.locked

  async function verifyIssue() {
    session?.guard(code)
    const check = await checkSheetWindow(dataset)
    return () => {
      session?.guard(code)
      check()
    }
  }

  function load(data: Book) {
    committed.current = data
    setDirty(false)
    queue.current = Promise.resolve(true)
    setBook(data)
    setHistory(restoreHistory(data))
    setRemoval(null)
    setOther(null)
    setStatus(data.version || data.favoritesVersion ? 'saved' : 'ready')
  }

  useEffect(() => {
    let ignore = false
    readBook(code).then(data => {
      if (!ignore) load(data)
    }).catch(() => {
      if (!ignore) setStatus('failed')
    })
    return () => { ignore = true }
  }, [code])

  // Each task takes its version from the preceding commit, never from a render.
  // A failed task blocks the whole chain until the user chooses how to recover.
  function enqueue(next: Book, scope: Scope | 'draft') {
    setStatus('saving')
    const task: Promise<boolean> = queue.current.then(async ok => {
      if (!ok || !committed.current) return false
      const { version, favoritesVersion } = committed.current
      const data = { ...next, version, favoritesVersion }
      try {
        const guard = scope === 'sheet' && dataset.source !== 'offline'
          ? await verifyIssue() : undefined
        const saved = await writeBook(data, scope, guard, dataset.next.date)
        if (scope === 'sheet') setIssueError('')
        if (scope === 'favorites') data.favoritesVersion = saved
        else data.version = saved
        committed.current = data
        if (queue.current === task) {
          setDirty(false)
          setBook(data)
          setStatus('saved')
        }
        return true
      } catch (error) {
        if (error instanceof IssueWriteError) {
          // Only the sheet operation failed. Earlier draft saves are still valid.
          setBook(committed.current)
          setDirty(false)
          setIssueError(error.message)
          if (error.recheck) session?.refresh()
          queue.current = Promise.resolve(true)
          setStatus(version || favoritesVersion ? 'saved' : 'ready')
        } else if (error instanceof BookConflictError) {
          const latest = await readBook(code).catch(() => null)
          setOther(latest)
          setStatus(latest ? 'conflict' : 'failed')
        } else {
          setStatus('failed')
        }
        return false
      }
    })
    queue.current = task
    return task
  }

  function change(next: History) {
    if (blocked || locked) return
    const draft = hasDraft(next.present) ? { ...next.present, id: book.draft?.id ?? newId() } : null
    const updated = { ...book, draft }
    setHistory(next)
    setBook(updated)
    setDirty(true)
    if (!warning) void enqueue(updated, 'draft')
  }

  // Only the scratch row is optimistic. Never erase it or publish a sheet edit
  // while a previous draft save or the confirming transaction can still abort.
  async function commit(next: Book | string, scope: Scope, deleted?: Removal) {
    if (scope === 'sheet' && readonly) return '本期已截止或待核实，号码单只读'
    if (typeof next === 'string') return next
    if (warning) return '本页有未保存的更改，请先处理保存提示'
    if (blocked) return '正在保存，请稍候'
    setBusy(true)
    const success = await enqueue(next, scope)
    if (success) setRemoval(old => deleted ?? (old?.scope === scope ? null : old))
    setBusy(false)
    return success ? '' : '操作未完成，原记录已保留'
  }

  async function confirm() {
    const error = await commit(saveEntry(book, history.present), 'sheet')
    if (!error) setHistory(createHistory())
    return error
  }

  function confirmCandidate(candidate: Draft) {
    return commit(saveCandidate(book, candidate), 'sheet')
  }

  async function copyPastDraft(previous: Book) {
    if (readonly || blocked || warning || status === 'saving') return '请等待当前期和草稿保存状态核实后再复制。'
    if (!dataset.history.some(draw => draw.code === previous.code)) return '原期记录不在当前历史范围。'
    setBusy(true)
    try {
      const copied = await transferDraft(previous, book, await verifyIssue())
      load(copied)
      setIssueError('')
      return ''
    } catch (error) {
      if (error instanceof IssueWriteError) {
        if (error.recheck) session?.refresh()
        return error.message
      }
      if (error instanceof BookConflictError) {
        const latest = await readBook(code).catch(() => null)
        if (!latest || latest.version !== book.version || latest.sourceId !== book.sourceId) {
          setOther(latest)
          setStatus(latest ? 'conflict' : 'failed')
        }
        return '草稿已在其他页面更新，未覆盖原记录。请重新读取后再试。'
      }
      return '复制失败，请检查本机存储。原记录已保留。'
    } finally {
      setBusy(false)
    }
  }

  function remove(id: string, scope: Scope) {
    const { picks, favorites } = book
    return scope === 'sheet'
      ? commit({ ...book, picks: picks.filter(p => p.id !== id) }, scope, { scope, picks })
      : commit({ ...book, favorites: favorites.filter(f => f.id !== id) }, scope, { scope, favorites })
  }

  function undoRemoval() {
    if (!removal) return
    return removal.scope === 'sheet'
      ? commit({ ...book, picks: removal.picks }, 'sheet')
      : commit({ ...book, favorites: removal.favorites }, 'favorites')
  }

  async function retry() {
    if (blocked) return
    setBusy(true)
    try {
      const latest = await readBook(code)
      const previous = committed.current
      if ((previous && latest.sourceId !== previous.sourceId) || latest.version !== (previous?.version ?? 0)
        || latest.favoritesVersion !== (previous?.favoritesVersion ?? 0)) {
        setOther(latest)
        setStatus('conflict')
      } else if (dirty) {
        committed.current = latest
        queue.current = Promise.resolve(true)
        await enqueue({ ...latest, draft: book.draft }, 'draft')
      } else {
        // A failed add, edit or delete is never replayed by retry.
        committed.current = latest
        queue.current = Promise.resolve(true)
        setBook(latest)
        setStatus('saved')
      }
    } catch {
      setStatus('failed')
    } finally {
      setBusy(false)
    }
  }

  async function resolve(keepDraft: boolean) {
    if (!other || blocked) return
    setBusy(true)
    try {
      const latest = await readBook(code)
      if (!keepDraft) return load(latest)
      // Independent favorite changes can be adopted. A new sheet needs a fresh comparison.
      if (latest.sourceId !== other.sourceId || latest.version !== other.version) {
        setOther(latest)
        return
      }
      const merged = { ...latest, draft: book.draft }
      committed.current = latest
      setOther(null)
      setRemoval(null)
      setBook(merged)
      queue.current = Promise.resolve(true)
      await enqueue(merged, 'draft')
    } catch {
      setOther(null)
      setStatus('failed')
    } finally {
      setBusy(false)
    }
  }

  function edit(entry: Entry) {
    return commit(saveEntry(book, { pick: entry, origin: entry.origin }, entry.id), 'sheet')
  }

  function favorite(name: string, ticket: Ticket, id?: string) {
    return commit(saveFavorite(book, name, ticket, id), 'favorites')
  }

  return { book, history, status, blocked, warning, change, edit, favorite, confirm, remove, undoRemoval,
    confirmCandidate: import.meta.env.MODE === 'assistant' ? confirmCandidate : undefined,
    removal, other, retry, resolve, dirty, issueError, copyPastDraft, readonly, locked }
}

export type BookControls = ReturnType<typeof useBook> & {
  destinations?: ReactNode
  remote?: {
    analysis: import('./useAnalysis').AnalysisSync
    syncNotice?: ReactNode
    title: string
    confirmLabel: string
    info: string
    notice?: ReactNode
    saving: boolean
    unavailable: boolean
  }
}
