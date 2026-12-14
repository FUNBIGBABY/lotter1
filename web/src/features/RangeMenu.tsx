import { CalendarRange, Check, ChevronDown } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { Draw } from '../domain/draw'

export type Range = { start: number; end: number }
export const recent = (length: number, n: number) => ({ start: Math.max(0, length - n), end: length - 1 })

type Props = { draws: readonly Draw[]; range: Range; onChange: (value: Range) => void }

export function RangeMenu({ draws, range, onChange }: Props) {
  const [open, setOpen] = useState(false)
  const [custom, setCustom] = useState(false)
  const [value, setValue] = useState(range)
  const menu = useRef<HTMLDivElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  const count = range.end - range.start + 1
  const options = [10, 20, 30, 50, 100].filter(n => n <= draws.length)
  const extra = !options.includes(draws.length)
  if (extra) options.push(draws.length)
  const label = (n: number) => (extra && n === draws.length ? '全部 ' : '近 ') + n + ' 期'
  const isRecent = range.end === draws.length - 1 && options.includes(count)

  useEffect(() => {
    if (!open) return
    function outside(e: Event) {
      if (!menu.current?.contains(e.target as Node)) setOpen(false)
    }
    // WebKit may leave focus on the dialog after tapping the menu button.
    function escape(e: KeyboardEvent) {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
      toggle.current?.focus({ preventScroll: true })
    }
    document.addEventListener('keydown', escape)
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    return () => {
      document.removeEventListener('keydown', escape)
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
    }
  }, [open])

  function choose(selected: Range) {
    onChange(selected)
    setOpen(false)
    toggle.current?.focus()
  }
  return (
    <div className="range relative" ref={menu}>
      <button ref={toggle} type="button" aria-expanded={open} className="range-button" onClick={() => {
        setCustom(false); setValue(range); setOpen(!open)
      }}>
        <CalendarRange size={16} className="calendar-icon" />
        {isRecent ? label(count) : '自选 ' + count + ' 期'}<ChevronDown size={14} />
      </button>
      {open && <div className="range-panel">
        {!custom ? <>
          {options.map(n => <button type="button" key={n} onClick={() => choose(recent(draws.length, n))}
            aria-pressed={isRecent && n === count}>
            {label(n)} {isRecent && n === count && <Check size={15} />}</button>)}
          <button type="button" onClick={() => setCustom(true)}>自定义范围</button>
        </> : <form onSubmit={e => { e.preventDefault(); choose(value) }}>
          {(['start', 'end'] as const).map(key => <label key={key}>
            {key === 'start' ? '起始期' : '结束期'}
            <select value={value[key]} onChange={e => setValue({ ...value, [key]: Number(e.target.value) })}>
              {draws.map((d, i) => <option key={d.code} value={i}>{d.code}</option>)}
            </select>
          </label>)}
          {value.start > value.end && <small>结束期不能早于起始期</small>}
          <button type="submit" className="primary" disabled={value.start > value.end}>应用范围</button>
        </form>}
      </div>}
    </div>
  )
}
