import { useEffect, useEffectEvent, useState } from 'react'
import { complete, type Color } from '../domain/chart'
import { apply, type Action, type Draft, type History, type Mode } from '../domain/picker'

export function lockedBall(draft: Draft, color: Color, n: number) {
  return color === 'red' ? draft.locked.reds.includes(n) : draft.locked.blue === n
}

export function excludedBall(draft: Draft, color: Color, n: number) {
  return (color === 'red' ? draft.excluded.reds : draft.excluded.blues).includes(n)
}

export function usePicker(history: History, change: (history: History) => void, blocked: boolean,
  paused: boolean, notify: (text: string) => void) {
  const [mode, setMode] = useState<Mode>('pick')
  const { present: draft, past, future } = history
  const { pick, locked, excluded } = draft
  const started = Boolean(pick.reds.length || pick.blue)
  const hasRules = Boolean(locked.reds.length || locked.blue || excluded.reds.length || excluded.blues.length)

  function act(action: Action) {
    if (blocked) return
    const result = apply(history, action)
    notify(result.error ?? '')
    if (result.error) return
    if (result.history !== history) change(result.history)
    if (action.type === 'clear' || action.type === 'resetRules' || action.type === 'random') setMode('pick')
  }
  function choose(color: Color, n: number, tool = mode) {
    act({ type: 'ball', mode: tool, color, n })
  }

  const stepHistory = useEffectEvent((type: 'undo' | 'redo') => act({ type }))
  useEffect(() => {
    if (paused) return
    function shortcut(e: KeyboardEvent) {
      if (e.defaultPrevented || e.altKey || !(e.ctrlKey || e.metaKey) || document.querySelector('dialog[open]')
        || !['y', 'z'].includes(e.key.toLowerCase())
        || (e.target instanceof Element && e.target.closest('input,select,textarea,[contenteditable]'))) return
      e.preventDefault()
      stepHistory(e.shiftKey || e.key.toLowerCase() === 'y' ? 'redo' : 'undo')
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [paused])

  return {
    draft, mode, started, hasRules, blocked, filled: complete(pick), canUndo: past.length > 0,
    canRedo: future.length > 0, act, choose,
    changeMode: (next: Mode) => { notify(''); setMode(next) },
  }
}

export type Picker = ReturnType<typeof usePicker>
