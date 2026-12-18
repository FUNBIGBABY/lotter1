import { ChevronDown, GitCompareArrows, PencilLine, Undo2 } from 'lucide-react'
import { useState } from 'react'
import { digits } from '../domain/chart'
import type { PlanChange } from '../domain/planChange'
import type { Ticket } from '../domain/tickets'
import type { Turn } from './AssistantChat'
import { Numbers } from './Numbers'
import './planChanges.css'

type Mode = 'edit' | 'undo' | 'compare'
type Actions = {
  turn: Turn
  busy: boolean
  editable: boolean
  onAction: (action: Mode, turn: Turn) => void
}

export function PlanChangeActions({ turn, busy, editable, onAction }: Actions) {
  const parent = turn.plan?.parent_revision
  if (!turn.plan || !turn.tickets || turn.tickets.length < 2 || (!editable && !parent)) return null
  return <div className="plan-change-actions">
    {editable && <button type="button" disabled={busy} onClick={() => onAction('edit', turn)}>
      <PencilLine size={14} aria-hidden />改这一组
    </button>}
    {editable && parent && <button type="button" disabled={busy} onClick={() => onAction('undo', turn)}>
      <Undo2 size={14} aria-hidden />撤销这次修改
    </button>}
    {parent && <button type="button" disabled={busy} onClick={() => onAction('compare', turn)}>
      <GitCompareArrows size={14} aria-hidden />对比上一版
    </button>}
  </div>
}

type EditorProps = {
  turn: Turn
  busy?: boolean
  onCancel: () => void
  onPreview: (change: PlanChange) => void
}

export function BatchEditor({ turn, busy, onCancel, onPreview }: EditorProps) {
  if (!turn.plan || !turn.tickets || turn.tickets.length < 2) return null
  return <article className="chat-turn plan-changes" data-testid="batch-editor" aria-label="改这一组">
    <div className="chat-reply">
      <div className="chat-meta">第 {turn.plan.revision} 版 · 本机免费改号</div>
      <EditForm key={turn.plan.set_id + '/' + turn.plan.revision}
        tickets={turn.tickets} busy={busy} onCancel={onCancel} onPreview={onPreview} />
    </div>
  </article>
}

function EditForm({ tickets, busy, onCancel, onPreview }: Omit<EditorProps, 'turn'> & { tickets: Ticket[] }) {
  const [position, setPosition] = useState(1)
  const [ball, setBall] = useState('blue')
  const [replacement, setReplacement] = useState('')
  const ticket = tickets[position - 1]
  const blue = ball === 'blue'
  const options = Array.from({ length: blue ? 16 : 33 }, (_, i) => i + 1)
    .filter(n => blue ? n !== ticket.blue : !ticket.reds.includes(n))
  return <form onSubmit={event => {
    event.preventDefault()
    onPreview({
      kind: 'edit', position, color: blue ? 'blue' : 'red',
      remove: blue ? ticket.blue : Number(ball.slice(4)),
      ...(replacement && { replacement: Number(replacement) }),
    })
  }}>
    <div className="plan-ticket-pair"><Numbers pick={ticket} /></div>
    <div className="plan-edit-fields">
      <label>要改的注
        <select disabled={busy} aria-label="要改的注" value={position} onChange={event => {
          setPosition(Number(event.currentTarget.value))
          setBall('blue')
          setReplacement('')
        }}>
          {tickets.map((_, i) => <option key={i} value={i + 1}>第 {i + 1} 注</option>)}
        </select>
      </label>
      <label>要换的球
        <select disabled={busy} aria-label="要换的球" value={ball} onChange={event => {
          setBall(event.currentTarget.value)
          setReplacement('')
        }}>
          <option value="blue">蓝球 {digits(ticket.blue)}</option>
          {ticket.reds.map(n => <option key={n} value={'red-' + n}>红球 {digits(n)}</option>)}
        </select>
      </label>
      <label>新号码
        <select disabled={busy} aria-label="新号码" value={replacement} onChange={event => setReplacement(event.currentTarget.value)}>
          <option value="">自动选择</option>
          {options.map(n => <option key={n} value={n}>{digits(n)}</option>)}
        </select>
      </label>
    </div>
    <div className="plan-change-buttons">
      <button type="button" className="secondary" onClick={onCancel}>取消</button>
      <button type="submit" disabled={busy} className="primary">预览改号</button>
    </div>
  </form>
}

type Props = {
  group: number
  source: Turn
  tickets: Ticket[]
  mode: Mode
  target?: Turn
  busy: boolean
  onCancel: () => void
  onConfirm: () => void
}

const headings = { edit: '修改预览', undo: '撤销预览', compare: '版本对比' }
const version = (n: number) => '第 ' + n + ' 版'

export function PlanChanges({ group, source, tickets, mode, target, busy, onCancel, onConfirm }: Props) {
  const original = source.tickets
  if (!source.plan || !original || tickets.length !== original.length || (mode !== 'edit' && !target?.plan)) return null
  const compare = mode === 'compare'
  const before = version(source.plan.revision)
  const after = target?.plan ? version(target.plan.revision) : '修改后'
  // A replacement may move several sorted red balls. Compare membership, not offsets.
  const rows = tickets.map((next, i) => {
    const old = original[i]
    const removed = old.reds.filter(n => !next.reds.includes(n)).map(digits)
    const added = next.reds.filter(n => !old.reds.includes(n)).map(digits)
    const blue = next.blue !== old.blue
    return { position: i + 1, old, next, removed, added, blue, changed: blue || removed.length > 0 }
  })
  const changes = rows.filter(row => row.changed)
  const unchanged = rows.length - changes.length
  return <article className="chat-turn plan-changes" data-testid="plan-changes" aria-label={headings[mode]}>
    <div className="chat-reply">
      <div className="chat-meta">{headings[mode]} · 本机免费</div>
      <h3>第 {group} 组 · {before}{compare ? ' 与 ' + after : mode === 'undo' ? ' 恢复到' + after : ''}</h3>
      {changes.length ? <div className="plan-differences">
        {changes.map(({ position, removed, added, blue, old, next }) =>
          <div key={position}>
            <strong>第 {position} 注</strong>
            <div>
              {!!removed.length && <div className="plan-red">红球 <b>{removed.join('、')}</b> → <b>{added.join('、')}</b></div>}
              {blue && <div className="plan-blue">蓝球 <b>{digits(old.blue)}</b> → <b>{digits(next.blue)}</b></div>}
            </div>
          </div>)}
        {unchanged > 0 && <small>其他 {unchanged} 注不变</small>}
      </div> : <p>{rows.length} 注号码完全相同。</p>}
      <details>
        <summary>查看全部 {rows.length} 注<ChevronDown size={15} aria-hidden /></summary>
        {rows.map(({ position, old, next, changed }) =>
          <div className="plan-ticket-pair" key={position}>
            <strong>第 {position} 注{!changed && ' · 未变'}</strong>
            <div>{changed && <span>{before}</span>}<Numbers pick={old} /></div>
            {changed && <div><span>{after}</span><Numbers pick={next} /></div>}
          </div>)}
      </details>
      {!compare && <p>确认后保留原版。试选和号码单不会自动更改。</p>}
      <div className="plan-change-buttons">
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>{compare ? '收起对比' : '取消'}</button>
        {!compare && <button type="button" className="primary" disabled={busy || !changes.length} onClick={onConfirm}>
          确认生成新版本
        </button>}
      </div>
    </div>
  </article>
}
