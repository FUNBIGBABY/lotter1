import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react'
import { AnalysisConflictError, readAnalysis, writeAnalysis, type Analysis } from '../data/markStore'
import type { Draw } from '../domain/draw'
import { markReducer, newEditor, projectMarks, sameMarks, trialTarget, type Mark } from '../domain/marks'
import { recent, type Range } from './RangeMenu'

type SaveStatus = 'temporary' | 'loading' | 'ready' | 'saving' | 'saved' | 'unavailable' | 'conflict'

export type ChartView = { startCode: string | null; endCode: string | null; connected: boolean }
export type AnalysisSync = {
  loading: boolean
  locked?: boolean
  status: 'ready' | 'saving' | 'offline' | 'conflict'
  records: readonly (Analysis & { updatedAt: number })[]
  save: (record: Analysis) => void
}

export function useAnalysis(draws: readonly Draw[], scope: string | null | { replay: string },
  initial?: ChartView & { marks?: readonly Mark[] }, sync?: AnalysisSync) {
  // A replay has a real target code for drawing but never opens the live mark store.
  const replay = scope !== null && typeof scope === 'object'
  const issue = replay ? null : scope
  const target = replay ? scope.replay : scope ?? trialTarget
  // A clock update may replace the history window without changing the target.
  // Keep the selected endpoints by issue, and never rehydrate over an active editor.
  const [bounds, setBounds] = useState(() => initial?.startCode && initial.endCode
    ? { startCode: initial.startCode, endCode: initial.endCode } : null)
  const range = useMemo(() => {
    if (bounds) {
      const start = draws.findIndex(d => d.code === bounds.startCode)
      const end = draws.findIndex(d => d.code === bounds.endCode)
      if (start >= 0 && end >= start) return { start, end }
    }
    return recent(draws.length, 10)
  }, [bounds, draws])
  const [connected, setConnected] = useState(initial?.connected ?? true)
  const history = useMemo(() => draws.slice(range.start, range.end + 1), [draws, range])
  const [editor, dispatch] = useReducer(markReducer, undefined, () => newEditor(issue ? [] : initial?.marks))
  const [localStatus, setStatus] = useState<SaveStatus>(issue ? 'loading' : 'temporary')
  const remote = issue ? sync : undefined
  const record = remote?.records.find(item => item.target === issue) ?? null
  const status: SaveStatus = !remote ? localStatus : remote.loading ? 'loading'
    : remote.status === 'offline' ? 'unavailable' : remote.status === 'ready'
      ? editor.marks.length ? 'saved' : 'ready' : remote.status
  // A live bookmark takes priority over the older range attached to saved marks.
  const viewChanged = useRef(!!initial)
  const lastSnapshot = useRef(editor.marks)
  const queue = useRef(Promise.resolve<number | null>(0))

  // Keep an account editor entirely separate from the visitor's IndexedDB
  // queue. A change that originated here is staged before a server update can
  // reset the editor. Only new server content may invalidate undo and redo.
  const priorMarks = useRef(editor.marks)
  const received = useRef<Analysis | null | undefined>(undefined)
  useLayoutEffect(() => {
    if (!remote || !issue || remote.loading) return
    const marks = editor.marks
    if (remote.locked) {
      // A stale, still-open chart may have just learned that another device
      // deleted its history. Never save the old editor or keep its undo stack.
      if (received.current !== null || editor.tool || marks.length || editor.undo.length || editor.redo.length) {
        received.current = null
        priorMarks.current = lastSnapshot.current = []
        dispatch({ type: 'load', marks: lastSnapshot.current })
      }
      return
    }
    const edited = priorMarks.current !== marks && lastSnapshot.current !== marks
    priorMarks.current = marks
    if (edited) {
      lastSnapshot.current = marks
      remote.save({ target: issue, version: received.current?.version ?? 0, marks, connected,
        startCode: history[0].code, endCode: history[history.length - 1].code })
      return
    }
    if (received.current === record || (received.current !== undefined && remote.status !== 'ready')) return
    received.current = record
    const incoming = record?.marks ?? []
    if (sameMarks(marks, incoming)) return
    lastSnapshot.current = incoming
    dispatch({ type: 'sync', marks: incoming })
    if (record && !viewChanged.current && !editor.start) {
      setBounds({ startCode: record.startCode, endCode: record.endCode })
      setConnected(record.connected)
    }
  }, [remote, record, editor.marks, editor.start, issue, connected, history])

  const local = !!issue && !remote
  useEffect(() => {
    if (!issue || !local) return
    let ignore = false
    setStatus('loading')
    const restore = (marks: readonly Mark[]) => {
      lastSnapshot.current = marks
      dispatch({ type: 'load', marks })
    }
    readAnalysis(issue).then(data => {
      if (ignore) return
      restore(data?.marks ?? [])
      if (data?.marks.length && !viewChanged.current) {
        setBounds({ startCode: data.startCode, endCode: data.endCode })
        setConnected(data.connected)
      }
      queue.current = Promise.resolve(data?.version ?? 0)
      setStatus(data?.marks.length ? 'saved' : 'ready')
    }).catch(() => {
      if (ignore) return
      restore([])
      queue.current = Promise.resolve(null)
      setStatus('unavailable')
    })
    return () => { ignore = true }
  }, [issue, local])

  // Capture the view at edit time. Browsing a different range alone must not replace the analysis.
  useEffect(() => {
    const marks = editor.marks
    if (!local || !issue || lastSnapshot.current === marks || status === 'loading') return
    lastSnapshot.current = marks
    if (status === 'unavailable' || status === 'conflict') return
    const startCode = history[0].code
    const endCode = history[history.length - 1].code
    setStatus('saving')
    const next = queue.current.then(async version => {
      if (version === null) return null
      try {
        const saved = await writeAnalysis({
          target: issue, marks, startCode, endCode, connected, version,
          // The live API window moves forward. Keep the original rows, including off-screen endpoints.
          snapshot: marks.length ? draws : undefined,
        }, version)
        if (queue.current === next) setStatus('saved')
        return saved
      } catch (error) {
        setStatus(error instanceof AnalysisConflictError ? 'conflict' : 'unavailable')
        return null
      }
    })
    queue.current = next
  }, [connected, editor.marks, history, status, issue, draws, local])

  const visible = useMemo(() => editor.hidden ? [] : projectMarks(editor.marks, history, target),
    [editor.hidden, editor.marks, history, target])

  function changeRange(value: Range) {
    viewChanged.current = true
    dispatch({ type: 'cancel' })
    if (draws[value.start] && draws[value.end]) {
      setBounds({ startCode: draws[value.start].code, endCode: draws[value.end].code })
    }
  }
  function changeView(value: boolean) {
    viewChanged.current = true
    setConnected(value)
  }

  return { editor, dispatch, visible, status, history, range, connected, changeRange, changeView, target, replay,
    account: !!remote, locked: !!remote?.locked }
}

export type AnalysisControls = ReturnType<typeof useAnalysis>
