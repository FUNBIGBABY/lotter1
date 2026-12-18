import { useLayoutEffect, useRef, useState } from 'react'
import { ChartNoAxesColumn, Layers, RefreshCw } from 'lucide-react'
import { batchSizes, enoughCombinations, insufficient } from '../domain/assistantBatch'
import { constraints, describe } from '../domain/assistantCommands'
import { complete, digits } from '../domain/chart'
import type { Draft } from '../domain/picker'
import { ticketKey, type Ticket } from '../domain/tickets'
import { Numbers, type InspectBall } from './Numbers'
import './batchPicks.css'

type Options = {
  draft: Draft
  paid: boolean
  disabled: boolean
  withPreferences: boolean
  close: () => void
  submit: (count: number, keep: boolean) => void
}

export function BatchOptions({ draft, paid, disabled, withPreferences, close, submit }: Options) {
  const ref = useRef<HTMLDialogElement>(null)
  const [count, setCount] = useState(3)
  const [keep, setKeep] = useState(false)
  const selected = describe(draft.pick)
  const rule = { action: keep ? 'complete' as const : 'suggest' as const, draft, count, label: '' }
  const enough = enoughCombinations(rule)
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return <dialog ref={ref} className="batch-options" aria-label="多注选号"
    onCancel={event => { event.preventDefault(); close() }}>
    <div className="dialog-header"><h2>多注选号</h2><Layers size={18} /></div>
    <div className="batch-body">
      <strong>这次想选几注？</strong>
      <div role="group" aria-label="生成注数">
        {batchSizes.map(n => <button key={n} type="button" aria-pressed={count === n}
          onClick={() => setCount(n)}>{n} 注</button>)}
      </div>
      <label><input type="checkbox" checked={keep} disabled={!selected || complete(draft.pick)}
        onChange={e => setKeep(e.currentTarget.checked)} />保留本行已选号码</label>
      <p>{complete(draft.pick) ? '本行已选齐，另选时只保留锁定号码。' : selected || '本行暂未选号。'}</p>
      <div className="batch-summary">
        <strong>整组共用条件</strong>
        <p>{constraints(rule) || '未指定必选或排除号码'}。{withPreferences && '同时沿用已授权的选号偏好。'}</p>
        <p>{paid ? '下一步核对发送内容。整组只请求 1 次 DeepSeek。' : '本机模拟，不计费。'}候选不会自动加入号码单。</p>
      </div>
      {!enough && <p role="alert">{insufficient}</p>}
    </div>
    <div className="batch-actions">
      <button type="button" className="secondary" onClick={close}>取消</button>
      <button type="button" className="primary" disabled={disabled || !enough}
        onClick={() => { close(); submit(count, keep) }}>{paid ? '下一步' : '生成候选'}</button>
    </div>
  </dialog>
}

type Results = {
  tickets: Ticket[]
  saved: readonly Ticket[]
  outdated: boolean
  paused: boolean
  disabled: boolean
  place: (value: Ticket | Ticket[]) => void
  inspect?: (position: number) => InspectBall
  again?: () => void
}

export function BatchResults({ tickets, saved, outdated, paused, disabled, place, again, inspect }: Results) {
  const existing = new Set(saved.map(ticketKey))
  const fresh = tickets.filter(ticket => !existing.has(ticketKey(ticket)))
  const uniqueRed = new Set(tickets.flatMap(ticket => ticket.reds))
  const uniqueBlue = new Set(tickets.map(ticket => ticket.blue))
  return <div className="batch-results">
    <div className="batch-meta">
      <strong>{tickets.length} 注候选</strong>
      <span>覆盖 {uniqueRed.size} 个红球 · {uniqueBlue.size} 个蓝球</span>
    </div>
    {tickets.map((ticket, i) => {
      const duplicate = !fresh.includes(ticket)
      return <div className="batch-ticket" key={i}>
        <span className="batch-index">{digits(i + 1)}</span>
        <Numbers pick={ticket} inspect={inspect?.(i + 1)} />
        {!outdated && <button type="button" aria-label={'第' + (i + 1) + '注放到图上'}
          title={duplicate ? '已在本期号码单' : '放到图上'} disabled={paused || duplicate}
          onClick={() => place(ticket)}>
          {duplicate ? '已存' : <><ChartNoAxesColumn size={15} /><span>上图</span></>}
        </button>}
      </div>
    })}
    {outdated ? <p className="chat-readonly">原期记录，仅供查看</p> : <>
      <div className="batch-actions">
        <button type="button" className="primary" disabled={paused || !fresh.length}
          onClick={() => place(fresh)}>整组放到图上</button>
        {again && <button type="button" className="secondary" disabled={disabled} onClick={again}>
          <RefreshCw size={13} />再生成
        </button>}
      </div>
      <p>整组上图会跳过已存号码，保留主行。逐注确认后才加入号码单。</p>
    </>}
  </div>
}
