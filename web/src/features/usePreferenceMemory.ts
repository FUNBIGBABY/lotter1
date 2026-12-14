import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { AccountError } from '../data/accountRequest'
import { readMemory, writeMemory, type Change, type Memory } from './preferenceApi'

// No browser persistence. A change of login or entry into a temporary chat
// cancels outstanding requests and discards all account preference values.
export function usePreferenceMemory(csrf?: string) {
  const [current, setCurrent] = useState<Memory>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const active = useRef<AbortController | null>(null)

  const request = useCallback(async (change?: { previous: Memory; value: Change }) => {
    if (!csrf || active.current) return
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    setError('')
    try {
      const next = change ? await writeMemory(csrf, change.previous, change.value, controller.signal)
        : await readMemory(csrf, controller.signal)
      controller.signal.throwIfAborted()
      setCurrent(next)
      return next
    } catch (reason) {
      if (!controller.signal.aborted) {
        if (!change) setCurrent(undefined)
        setError(reason instanceof AccountError ? reason.message : '偏好服务暂不可用，请刷新后重试。')
      }
    } finally {
      if (active.current === controller) {
        active.current = null
        setBusy(false)
      }
    }
  }, [csrf])

  useLayoutEffect(() => {
    setCurrent(undefined)
    setBusy(false)
    setError('')
    if (!csrf) return
    void request()
    return () => {
      active.current?.abort()
      active.current = null
    }
  }, [csrf, request])

  return {
    current, busy, error, refresh: () => request(),
    change: (value: Change) => current && request({ previous: current, value }),
  }
}
