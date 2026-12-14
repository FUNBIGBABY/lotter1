import { Check, Dices, Plus, Star, Trash2, X } from 'lucide-react'
import { digits } from '../domain/chart'
import { LockBadge } from './PickerTools'
import { lockedBall, type Picker } from './usePicker'

type Props = {
  picker: Picker
  code: string | null
  paused: boolean
  addTicket: () => void
  openFavorites: () => void
  readonly?: boolean
  issueLocked?: boolean
}

export function SelectionBar({ picker, code, paused, addTicket, openFavorites, readonly, issueLocked }: Props) {
  const { draft, mode, act, choose, started, filled, hasRules } = picker
  const { reds, blue } = draft.pick
  const totals = '已选 ' + reds.length + ' 个红球，' + Number(!!blue) + ' 个蓝球'

  return <section className="surface selection" aria-label="当前选号" inert={paused}>
    <div className="selection-label">
      <h2>{issueLocked ? '原期草稿' : code ? '本期选号' : '临时试选'}</h2>
      <span>{code ? '第 ' + code + ' 期' : '可手动收藏'}</span>
    </div>
    <div className="selected-slots" aria-label={totals}>
      {Array.from({ length: 7 }, (_, i) => {
        const isBlue = i === 6
        const n = isBlue ? blue : reds[i]
        const color = isBlue ? 'blue' : 'red'
        const locked = !!n && lockedBall(draft, color, n)
        const action = mode === 'lock' ? (locked ? '解锁' : '锁定') : mode === 'exclude' ? '排除' : '取消'
        const name = (isBlue ? '蓝球 ' : '红球 ') + (n ? digits(n) : '')
        const label = locked && mode !== 'lock' ? name + ' 已锁定，请先解锁' : action + '已选' + name
        return <span className="slot" key={i}>
          {isBlue && <Plus size={16} className="between" />}
          {n ? <button type="button" className={'ball ' + color}
            data-locked={locked} data-remove={action === '取消' && !locked}
            aria-label={label} title={label}
            disabled={issueLocked} onClick={() => choose(color, n)}>
            <span>{digits(n)}</span><X size={16} />{locked && <LockBadge />}</button>
            : <span className={'ghost ' + color}><Plus size={15} /></span>}
        </span>
      })}
    </div>
    <span className="sr-only" aria-live="polite">{totals}</span>
    <div className="actions flex items-center">
      <button className="clear" aria-label="清空选号" title="清空当前试选和规则，可撤销"
        disabled={issueLocked || (!started && !hasRules)} onClick={() => act({ type: 'clear' })}><Trash2 size={16} />清空</button>
      <button className="secondary" disabled={issueLocked} onClick={() => act({ type: 'random' })}>
        <Dices size={18} />{filled ? '换一注' : started ? '随机补齐' : '随机一注'}
      </button>
      {code ? <button className="primary" disabled={readonly} onClick={addTicket}>
        {filled ? <Check size={18} /> : <Plus size={18} />}加入号码单
      </button> : <button className="secondary" onClick={openFavorites}><Star size={16} />常用号码</button>}
    </div>
  </section>
}
