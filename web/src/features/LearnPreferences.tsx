import { useId, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { digits } from '../domain/chart'
import { learnPreferences } from '../domain/learnPreferences'
import type { Preference } from '../domain/preferences'
import type { Ticket } from '../domain/tickets'

type Props = {
  saved: readonly Ticket[]
  items: readonly Preference[]
  blocked: boolean
  save: (selection: Preference[]) => void
}

type Preview = ReturnType<typeof learnPreferences> & {
  source: readonly Ticket[]
  selected: Preference[]
}

export function LearnPreferences({ saved, items, blocked, save }: Props) {
  const id = useId()
  const [preview, setPreview] = useState<Preview>()
  // A refreshed sheet invalidates the choices. Only a new click analyses it.
  const current = preview?.source === saved ? preview : undefined
  return <div className="pref-learn">
    <button type="button" aria-label="从号码单学习" aria-expanded={!!current} disabled={blocked}
      onClick={() => setPreview(current ? undefined : { ...learnPreferences(saved, items), source: saved, selected: [] })}>
      从号码单学习<span>仅本机统计</span><ChevronDown size={16} />
    </button>
    {current && <>
      <p role="status">{current.sample < 2 ? '请先在本期个人号码单保存至少 2 注不同的号码。'
        : <>本期个人号码单去重后有 {current.sample} 注。{!current.suggestions.length
          ? '还没有重复选过且未设置偏好的号码。'
          : '只推荐选过至少两次且未设置偏好的球。按次数从多到少，最多列出 3 红 1 蓝。次数相同的按号码从小到大排列。'}</>}</p>
      {!!current.suggestions.length && <>
        <div className="pref-choices">
          {current.suggestions.map(({ preference, count }, index) => {
            const { color, num } = preference
            const label = color === 'red' ? '红球' : '蓝球'
            const selected = current.selected.includes(preference)
            return <label key={color + num} className={color}>
              <input type="checkbox" aria-label={'喜欢' + label + ' ' + digits(num)}
                aria-describedby={id + index} disabled={blocked} checked={selected}
                onChange={() => setPreview({ ...current, selected: selected
                  ? current.selected.filter(p => p !== preference) : [...current.selected, preference] })} />
              <b>{digits(num)}</b>{label}<span id={id + index}>{count} 次</span>
            </label>
          })}
        </div>
        <button type="button" className="primary" disabled={blocked || !current.selected.length}
          onClick={() => save(current.selected)}>确认保存为喜欢</button>
      </>}
    </>}
  </div>
}
