import { useLayoutEffect, useRef, useState } from 'react'
import { ChevronLeft, Heart, RefreshCw, Sparkles, Undo2, X } from 'lucide-react'
import { digits } from '../domain/chart'
import { live, personal, profileLabel } from '../trialModes'
import type { Ticket } from '../domain/tickets'
import { LearnPreferences } from './LearnPreferences'
import { describePreferences, onceText, updatePreferences, type Intent, type Preference } from '../domain/preferences'
import { samePreferences, type Change } from './preferenceApi'
import type { usePreferenceMemory } from './usePreferenceMemory'
import './preferences.css'

export type PanelProps = {
  request: Intent | null
  show: (value: Intent | null) => void
  pending: boolean
  disabled: boolean
  once: (value: string) => void
  apply: () => void
}
type Props = PanelProps & { memory: ReturnType<typeof usePreferenceMemory>; saved?: readonly Ticket[] }
const choices = { keep: '保留', like: '喜欢', exclude: '排除' } as const
const colors = { red: '红球', blue: '蓝球' } as const

function Editor({ memory, request, show, once, disabled, saved }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const { current, busy, error, refresh, change } = memory
  const [proposal, setProposal] = useState(request?.kind === 'query' ? null : request)
  const [name, setName] = useState<Preference['choice']>('keep')
  const [color, setColor] = useState<Preference['color']>('red')
  const [numbers, setNumbers] = useState('')
  const [undo, setUndo] = useState<Preference[]>()
  const [message, setMessage] = useState('')
  const enabled = !!current?.enabled
  const items = current?.items ?? []
  const blocked = busy || !!error

  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    void refresh()
    return () => element.close()
  }, [])

  async function write(value: Change, success: string, reverting = false) {
    if (blocked || !current) return
    setMessage('')
    if ('items' in value && samePreferences(value.items, items)) {
      setMessage('当前偏好没有变化。')
      return
    }
    const next = await change(value)
    if (!next) return
    setUndo('items' in value && !reverting ? items : undefined)
    // Enabling and saving a proposed rule are separate acts of consent.
    if (!('enabled' in value && value.enabled && suggested)) setProposal(null)
    setNumbers('')
    setMessage(success)
  }

  function modify(values: Preference[], remove = false) {
    const next = updatePreferences(items, values, remove)
    if (typeof next === 'string') return setMessage(next)
    void write({ items: next }, remove ? '已移除所选偏好。' : '已保存偏好。')
  }

  function add() {
    const raw = numbers.normalize('NFKC').trim()
    if (!/^\d{1,2}(?:[\s,、]+\d{1,2})*$/.test(raw)) return setMessage('请填入号码，例如 08、16。')
    modify(raw.split(/[\s,、]+/).map(n => ({ choice: name, color, num: Number(n) })))
  }

  function reload() {
    setUndo(undefined)
    setMessage('')
    void refresh()
  }

  const suggested = proposal && 'items' in proposal && proposal.kind !== 'remove' ? proposal.items : null
  const applied = proposal?.kind === 'save' && proposal.alreadyApplied
  return <dialog ref={dialog} className="preference-panel" aria-label="偏好记忆"
    onCancel={event => { event.preventDefault(); if (!busy) show(null) }}>
    <header>
      <button aria-label="返回选号助手" disabled={busy} onClick={() => show(null)}><ChevronLeft size={20} /></button>
      <h2>偏好记忆</h2>
      <button aria-label="刷新偏好" disabled={busy} onClick={reload}><RefreshCw size={16} /></button>
    </header>
    <div className="pref-scroll">
      <div className="pref-policy">
        <div><strong>长期偏好记忆</strong>
          <button type="button" role="switch" aria-label="长期偏好记忆" aria-checked={enabled}
            disabled={blocked || !current} onClick={() => void write({ enabled: !enabled },
              enabled ? '已关闭记忆，原偏好暂停使用。' : '已开启记忆。请单独确认要长期保存的号码。')}>
            {enabled ? '已开启' : '开启记忆'}<i />
          </button>
        </div>
        <p>开启后，普通对话会沿用{profileLabel}偏好。本次指令优先。关闭后暂停读写，重新开启可恢复。</p>
      </div>
      {busy && <p role="status">正在核实偏好…</p>}
      {error && <div className="pref-error" role="alert">{error} <button disabled={busy} onClick={reload}>刷新偏好</button></div>}
      {!!message && !error && !busy && <p role="status" className="pref-feedback">{message}</p>}
      {suggested && <div className="pref-proposal">
        <strong>{describePreferences(suggested)}</strong>
        <p>{applied ? '这些条件已用于本次策略。开启记忆并确认保存后，才会更新同色号码的长期偏好。'
          : enabled ? '仅本次使用不会改变长期偏好。' : '记忆尚未开启，可以仅用于本次选号。开启不会自动保存这组号码。'}</p>
        <div>
          {applied ? <button className="secondary" disabled={busy} onClick={() => show(null)}>不保存</button>
            : <button className="secondary" disabled={busy || disabled} onClick={() => once(onceText(suggested))}>仅本次</button>}
          {enabled && <button className="primary" disabled={blocked} onClick={() => modify(suggested)}>
            {proposal?.kind === 'ambiguous' ? '以后记住' : '确认保存'}
          </button>}
        </div>
      </div>}
      {enabled && <>
        {live && saved && !proposal && <LearnPreferences key={current?.version} saved={saved}
          items={items} blocked={blocked} save={modify} />}
        <div className="pref-heading">
          <h3>已保存 · {items.length}</h3>
          {undo && <button disabled={blocked} onClick={() => void write({ items: undo }, '已撤销上次变更。', true)}>
            <Undo2 size={14} />撤销
          </button>}
          {!!items.length && <button disabled={blocked} onClick={() => setProposal({ kind: 'clear' })}>清空偏好</button>}
        </div>
        {proposal?.kind === 'clear' || proposal?.kind === 'remove' ? <div className="pref-proposal">
          <p>{proposal.kind === 'clear' ? '清空' + profileLabel + '的全部选号偏好？' : '移除' + proposal.items.map(p => colors[p.color] + ' ' + digits(p.num)).join('、') + '的偏好？'}</p>
          <div>
            <button className="secondary" disabled={busy} onClick={() => setProposal(null)}>取消</button>
            <button className="primary" disabled={blocked} onClick={() => proposal.kind === 'clear'
              ? void write({ items: [] }, '已清空偏好。') : modify(proposal.items, true)}>
              {proposal.kind === 'clear' ? '确认清空' : '确认移除'}
            </button>
          </div>
        </div> : null}
        <div className="pref-items" data-testid="preferences">
          {!items.length && <p>还没有保存偏好。试试添加两个常用红球。</p>}
          {items.map(item => <button key={item.color + item.num} disabled={blocked} className={item.color}
            aria-label={'移除' + colors[item.color] + ' ' + digits(item.num)}
            onClick={() => { setMessage(''); setProposal({ kind: 'remove', items: [item] }) }}>
            <b>{digits(item.num)}</b>{choices[item.choice]}{colors[item.color]}<X size={13} />
          </button>)}
        </div>
        <form className="pref-edit" onSubmit={event => { event.preventDefault(); add() }}>
          <h3>添加或修改号码</h3>
          <div>
            <select aria-label="球色" value={color} onChange={event => setColor(event.target.value as typeof color)}>
              <option value="red">红球</option><option value="blue">蓝球</option>
            </select>
            <select aria-label="偏好类型" value={name} onChange={event => setName(event.target.value as typeof name)}>
              <option value="keep">保留</option><option value="like">喜欢</option><option value="exclude">排除</option>
            </select>
            <input type="text" aria-label="偏好号码" maxLength={128} value={numbers} autoComplete="off"
              placeholder={color === 'red' ? '如 08、16' : '如 05'} onChange={event => setNumbers(event.target.value)} />
          </div>
          <p>优先满足保留和排除，再尽量选入喜欢的号码。同色同号只保留最新设置。</p>
          <button className="primary" disabled={blocked || !numbers.trim()}>保存偏好</button>
        </form>
      </>}
      {!enabled && !error && !busy && <p>{personal ? '开启后，个人偏好保存在这台电脑上。' : '开启后可以跨设备查看和修改。'}
        {live && '你也可以点「从号码单学习」挑选本期常用号码。'}历史消息、生日和号码单不会自动导入。</p>}
    </div>
  </dialog>
}

export function PreferencePanel(props: Props) {
  const { memory, request, pending, disabled, show, apply } = props
  const enabled = memory.current?.enabled && !memory.error
  return <div className="preference-bar">
    <button disabled={pending} onClick={() => show({ kind: 'query' })}>
      <Heart size={14} fill={enabled ? 'currentColor' : 'none'} />
      {memory.error ? '重新核实偏好' : enabled ? '查看我的偏好' : '偏好记忆'}
    </button>
    {enabled && memory.current?.items.length ? <button disabled={disabled} onClick={apply}>
      <Sparkles size={13} />按我的偏好
    </button> : <span>{memory.error ? '暂不沿用偏好' : memory.busy ? '核实中' : enabled ? '暂无偏好' : '未开启'}</span>}
    {request && <Editor {...props} />}
  </div>
}
