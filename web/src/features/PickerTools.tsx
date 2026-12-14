import { Ban, LockKeyhole, MousePointer2, Redo2, Undo2, X } from 'lucide-react'
import { columns } from '../domain/chart'
import { excludedBall, lockedBall, type Picker } from './usePicker'

const modes = [
  { key: 'pick', label: '手选', Icon: MousePointer2 },
  { key: 'lock', label: '锁定', Icon: LockKeyhole },
  { key: 'exclude', label: '排除', Icon: Ban },
] as const

export function LockBadge() {
  return <i className="lock-badge" aria-hidden="true"><LockKeyhole size={10} /></i>
}

export function PickerTools({ picker }: { picker: Picker }) {
  const { mode, changeMode, act, canUndo, canRedo } = picker
  return <div role="group" className="pick-tools" aria-label="选号工具">
    {modes.map(({ key, label, Icon }) =>
      <button type="button" key={key} aria-label={label} aria-pressed={mode === key} disabled={picker.blocked}
        onClick={() => changeMode(key)}>
        <Icon size={15} />{label}
      </button>)}
    <span className="divider" />
    <button type="button" aria-label="撤销选号" title="撤销选号 (Ctrl+Z)" disabled={picker.blocked || !canUndo}
      onClick={() => act({ type: 'undo' })}><Undo2 size={17} /></button>
    <button type="button" aria-label="恢复选号" title="恢复选号 (Ctrl+Shift+Z)" disabled={picker.blocked || !canRedo}
      onClick={() => act({ type: 'redo' })}><Redo2 size={17} /></button>
  </div>
}

export function PickRules({ picker }: { picker: Picker }) {
  const { draft, mode, act, hasRules, choose } = picker
  if (!hasRules && mode === 'pick') return null
  const groups = [
    { label: '锁定', key: 'lock', Icon: LockKeyhole, matches: lockedBall, action: '解锁' },
    { label: '排除', key: 'exclude', Icon: Ban, matches: excludedBall, action: '取消排除' },
  ] as const

  return <div className="rule-summary">
    {mode !== 'pick' && <span className="rule-hint">
      {mode === 'lock' ? '点号码锁定，再点解锁。换一注时保留锁定球。' : '点未选号码排除，再点取消。随机时跳过排除球。'}
    </span>}
    {hasRules && <div className="rule-items">
      <div className="rule-groups">
        {groups.map(({ label, key, Icon, matches, action }) => {
          const balls = columns.filter(c => matches(draft, c.color, c.n))
          return balls.length > 0 && <div key={key} className="rule-group">
            <span><Icon size={13} />{label}</span>
            {balls.map(c => {
              const name = (c.color === 'red' ? '红球 ' : '蓝球 ') + c.label
              return <button key={c.id} type="button" aria-label={action + name} className={c.color}
                title={action + name} disabled={picker.blocked} onClick={() => choose(c.color, c.n, key)}>
                {c.color === 'red' ? '红' : '蓝'} {c.label}<X size={11} />
              </button>
            })}
          </div>
        })}
      </div>
      <button type="button" className="reset-rules" title="解除全部锁定和排除，保留已选号码"
        disabled={picker.blocked} onClick={() => act({ type: 'resetRules' })}>重置规则</button>
    </div>}
  </div>
}
