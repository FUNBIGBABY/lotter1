import { profileLabel } from '../trialModes'
import { useLayoutEffect, useRef, useState } from 'react'
import { Check, ChevronRight, Columns3, Flame, RefreshCw, Scale, SlidersHorizontal, X } from 'lucide-react'
import { constraints } from '../domain/assistantCommands'
import { complete } from '../domain/chart'
import type { Draft } from '../domain/picker'
import { describePreferences, type Preference } from '../domain/preferences'
import { strategyOverrides, type StrategyIntent } from '../domain/strategyIntent'
import type { StrategyKind } from '../domain/strategyPicks'
import type { Ticket } from '../domain/tickets'
import { Numbers } from './Numbers'
import type { StrategyTurn, useStrategies } from './useStrategies'
import './strategyCard.css'

const methods = {
  balanced: { name: '均衡', Icon: Scale, aim: '红球奇偶各 3 颗，三区各 2 颗' },
  hot: { name: '热号', Icon: Flame, aim: '优先选当前范围开出次数多的球' },
  spread: { name: '分散', Icon: Columns3, aim: '减少与本期已存、本批候选的重合' },
}
const kinds = Object.keys(methods) as StrategyKind[]

function manual(draft: Draft, keep: boolean) {
  return constraints({ action: keep ? 'complete' : 'suggest', draft, label: '' })
}

type DialogProps = {
  draft: Draft
  hasMemory: boolean
  temporary: boolean
  busy: boolean
  disabled: boolean
  problem: string
  conflict?: Preference[]
  close: () => void
  confirm: () => void
  generate: (intent: StrategyIntent) => void
}

export function StrategyDialog(props: DialogProps) {
  const { draft, hasMemory, temporary, disabled, busy, conflict, close } = props
  const dialog = useRef<HTMLDialogElement>(null)
  const [chosen, choose] = useState(kinds)
  const [keep, setKeep] = useState(!complete(draft.pick))
  const [useMemory, setUseMemory] = useState(hasMemory)
  const [text, setText] = useState('')
  const [error, setError] = useState('')
  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])

  function submit() {
    if (disabled) return
    if (conflict) return props.confirm()
    const once = strategyOverrides(text)
    if (typeof once === 'string') return setError(once)
    setError('')
    props.generate({ kinds: chosen, once, memory: useMemory && hasMemory ? 'use' : 'skip', keepPick: keep })
  }

  return <dialog className="strategy-dialog" aria-label={conflict ? '确认锁定冲突' : '策略选号'} ref={dialog}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); if (!busy) close() }}>
    <div className="dialog-header">
      <h2>{conflict ? '确认锁定冲突' : '策略选号'}</h2>
      <button className="icon-button" aria-label="关闭策略" disabled={busy} onClick={close}><X size={18} /></button>
    </div>
    <form onSubmit={event => { event.preventDefault(); submit() }}>
      <div className="strategy-settings">
        {conflict ? <>
          <strong>手动锁定和{profileLabel}偏好有冲突</strong>
          <p>本次将优先保留锁定号码，跳过「{describePreferences(conflict)}」。{profileLabel}偏好保持原样。</p>
          <p>{manual(draft, false)}</p>
        </> : <>
          <strong>每种选一注</strong><span>本机生成 · 不计次数</span>
          <div className="strategy-choices">{kinds.map(kind => {
            const { name, Icon, aim } = methods[kind]
            const selected = chosen.includes(kind)
            return <button key={kind} type="button" aria-label={name} aria-pressed={selected}
              onClick={() => choose(selected ? chosen.filter(other => other !== kind) : [...chosen, kind])}>
              <Icon size={19} /><span><b>{name}</b>{aim}</span><i>{selected && <Check size={15} />}</i>
            </button>
          })}</div>
          <div className="strategy-options">
            <label><input type="checkbox" checked={keep} onChange={e => setKeep(e.target.checked)} />保留已选号码</label>
            {hasMemory && <label><input type="checkbox" checked={useMemory} onChange={e => setUseMemory(e.target.checked)} />
              {temporary ? '沿用只读偏好' : '沿用' + profileLabel + '偏好'}</label>}
          </div>
          <p>{manual(draft, keep) || '暂无必选或排除号码'}。锁定和排除始终生效。</p>
          <label className="strategy-once">本次条件
            <input aria-label="本次条件" value={text} onChange={e => { setText(e.target.value); setError('') }}
              autoComplete="off" maxLength={180} placeholder="保留红球 08，排除蓝球 05" />
          </label>
          <p>本次条件优先于{profileLabel}偏好，不会自动保存。历史统计不能提高中奖概率。</p>
        </>}
        {(error || props.problem) && <p role="alert">{error || props.problem}</p>}
      </div>
      <div className="strategy-controls">
        <button type="button" className="secondary" disabled={busy} onClick={close}>取消</button>
        <button type="submit" className="primary" disabled={disabled || !chosen.length}>
          {busy ? '核实偏好中…' : conflict ? '本次保留锁定' : '生成并比较'}
        </button>
      </div>
    </form>
  </dialog>
}

type CardProps = {
  turn: StrategyTurn
  actions: ReturnType<typeof useStrategies>
  check: (ticket: Ticket) => void
}

function Comparison({ turn, close }: { turn: StrategyTurn; close: () => void }) {
  const { strategy, comparison } = turn
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  return <dialog ref={dialog} className="strategy-dialog" aria-label="策略对比明细"
    onCancel={event => { event.preventDefault(); event.stopPropagation(); close() }}
    onClick={event => { if (event.target === dialog.current) close() }}>
    <div className="dialog-header">
      <h2>策略对比明细</h2>
      <button className="icon-button" aria-label="关闭对比" onClick={close}><X size={18} /></button>
    </div>
    <div className="strategy-details">
      <div className="strategy-range">{turn.range} · 已核实 {strategy.verified} 期</div>
      {strategy.picks.map(({ ticket, kind }, i) => {
        const { odd, sum, zones } = comparison.rows[i]
        return <div key={i} className="strategy-summary-row">
          <strong>{i + 1} · {methods[kind].name}</strong><Numbers pick={ticket} />
          <p>和值 {sum} · 奇偶 {odd}∶{6 - odd} · 三区 {zones.join('∶')}</p>
        </div>
      })}
      {comparison.pairs.map(pair => <div className="strategy-pair" key={pair.first + '-' + pair.second}>
        第 {pair.first}、{pair.second} 注重合 <b>{pair.reds} 红 · {pair.blue} 蓝</b>
      </div>)}
      {comparison.rows.map((row, i) => <p key={i}><b>第 {i + 1} 注</b> · {methods[strategy.picks[i].kind].aim}。
        {row.redCount != null && `样本中六颗红球合计开出 ${row.redCount} 次，蓝球开出 ${row.blueCount} 次。`}
        {row.closest && (row.closest.total
          ? `与已存第 ${row.closest.index} 注最接近，重合 ${row.closest.reds} 红、${row.closest.blue} 蓝。`
          : '与已存号码均无同色重合。')}
      </p>)}
      <p>按生成时的本期号码单（{comparison.saved} 注）比较。只计算同色重合，历史次数不代表未来概率。</p>
    </div>
  </dialog>
}

export function StrategyCard({ turn, actions, check }: CardProps) {
  const [comparing, setComparing] = useState(false)
  const { strategy, comparison, intent } = turn
  const { picks, verified, skipped, applied, notes } = strategy
  const { disabled, remember } = actions
  const hand = manual(strategy.rules, !!intent.keepPick)
  return <article className="chat-turn">
    <div className="chat-user">{turn.label}</div>
    <div className="strategy-card">
      <div className="chat-meta"><SlidersHorizontal size={15} />本机策略 · 不计次数
        <button onClick={() => setComparing(true)}>对比明细<ChevronRight size={15} /></button>
      </div>
      <h3>{picks.length} 注覆盖 {comparison.reds} 个红球、{comparison.blues} 个蓝球</h3>
      <div className="strategy-range">{turn.range} · 已核实 {verified} 期
        {!!comparison.skipped && ' · 跳过 ' + comparison.skipped + ' 期'}</div>
      {picks.length < intent.kinds.length && <p>可用方案少于所选注数，原因见下方。</p>}
      {picks.map(({ kind, ticket }, i) => {
        const { name, Icon } = methods[kind]
        const { odd, sum, zones } = comparison.rows[i]
        return <section key={i} className="strategy-pick" aria-label={name + '第 ' + (i + 1) + ' 注'}>
          <div>
            <strong><Icon size={15} />{i + 1} · {name}</strong>
            <button disabled={disabled} onClick={() => check(ticket)}>查历史</button>
            <button disabled={disabled} onClick={() => actions.place(turn, ticket)}>放到图上</button>
          </div>
          <Numbers pick={ticket} />
          <p>红球和值 {sum} · 奇偶 {odd}∶{6 - odd} · 三区 {zones.join('∶')}</p>
        </section>
      })}
      {hand && <p>手动条件 · {hand}</p>}
      {!!intent.once.length && <p>本次条件 · {describePreferences(intent.once)}</p>}
      {!!applied.length && <p>已沿用 · {describePreferences(applied)}</p>}
      {!!skipped.length && <p>未采用 · {describePreferences(skipped)}</p>}
      {intent.memory === 'skip' && <p>本次未使用{profileLabel}偏好。</p>}
      {notes.map(note => <p key={note}>{note}</p>)}
      <div className="strategy-actions">
        <button disabled={disabled} onClick={() => actions.again(turn)}><RefreshCw size={14} />再来一组</button>
        {!!intent.once.length && remember && <button disabled={disabled} onClick={() => remember(intent.once)}>记住本次条件</button>}
      </div>
    </div>
    {comparing && <Comparison turn={turn} close={() => setComparing(false)} />}
  </article>
}
