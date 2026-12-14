import { useLayoutEffect, useRef, useState } from 'react'
import type { ReplayWindow } from '../data/replayApi'
import { ReplayConflictError, writeReplay, type ReplayProgress, type ReplaySave } from '../data/replayStore'

type Status = 'ready' | 'saving' | 'saved' | 'conflict' | 'unavailable'

// Null means a new replay. Undefined means reading storage failed, so we must
// never write a blank replacement for a record we could not inspect.
export function useReplaySave(data: ReplayWindow, initial: ReplaySave | null | undefined, progress: ReplayProgress) {
  const [status, setStatus] = useState<Status>(initial === undefined ? 'unavailable' : initial ? 'saved' : 'ready')
  const last = useRef(progress)
  const dirty = useRef(false)
  const queue = useRef(Promise.resolve<number | null>(initial?.version ?? 0))

  useLayoutEffect(() => {
    if (last.current === progress) return
    last.current = progress
    dirty.current = true
    if (status === 'unavailable' || status === 'conflict') return
    setStatus('saving')
    const task = queue.current.then(async version => {
      if (version === null) return null
      try {
        const saved = await writeReplay(data, progress, version)
        if (task === queue.current) {
          dirty.current = false
          setStatus('saved')
        }
        return saved
      } catch (error) {
        setStatus(error instanceof ReplayConflictError ? 'conflict' : 'unavailable')
        return null
      }
    })
    queue.current = task
  }, [data, progress, status])

  function canLeave() {
    return status !== 'saving' && (!dirty.current ||
      window.confirm('本页的回放进度未保存，继续会放弃这些更改。是否继续？'))
  }
  return { status, canLeave }
}
