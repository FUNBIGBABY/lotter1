import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowUp, ChartNoAxesColumn, ChevronDown, Layers, RefreshCw, Sparkles, X } from 'lucide-react'
import type { components } from '../data/api.generated'
import { compareTickets, constraints, describe, prompts, type Command, type Instruction } from '../domain/assistantCommands'
import { complete, digits } from '../domain/chart'
import type { Draw } from '../domain/draw'
import type { Draft } from '../domain/picker'
import type { Ticket } from '../domain/tickets'
import { Numbers } from './Numbers'

type Frequencies = components['schemas']['DrawFrequencies']
export type Turn = {
  simulated: boolean | null
  memory?: string
  archived?: { issue: string; generation: number; version: number }
  instruction: Instruction
  version: number
  range: string
  answer: string
  ticket: Ticket | null
  statistics?: Frequencies
}

type Props = {
  mode: 'DeepSeek 试用' | '本机模拟' | '模式待核实'
  generation: number
  archived?: Turn[]
  navigation?: ReactNode
  preferences?: ReactNode
  localCommand?: boolean
  earlier?: ReactNode
  temporary?: boolean
  issue: string
  rowLabel: string
  draft: Draft
  history: readonly Draw[]
  saved: readonly Ticket[]
  turns: readonly Turn[]
  pending: string
  remaining: string
  reload: ReactNode
  notice: string
  blocked: string
  paused: boolean
  disabled: boolean
  text: string
  input: (text: string) => void
  onClose: () => void
  onSubmit: (command?: Command) => void
  onPlace: (turn: Turn) => void
  again: (turn: Turn) => void
}

function FrequenciesTable({ stats }: { stats: Frequencies }) {
  return <details className="chat-stats">
    <summary>查看各球次数<ChevronDown size={15} /></summary>
    {(['red', 'blue'] as const).map(color => <div key={color} className={color}>
      <h4>{color === 'red' ? '红球' : '蓝球'} · 开出次数</h4>
      <div>{stats[color === 'red' ? 'red_counts' : 'blue_counts'].map((count, i) =>
        <span key={i}><b>{digits(i + 1)}</b>{count} 次</span>)}</div>
    </div>)}
  </details>
}

function Reply({ turn, props }: { turn: Turn; props: Props }) {
  const { instruction, ticket, statistics, answer } = turn
  const asking = instruction.action === 'ask'
  const issue = turn.archived?.issue ?? props.issue
  const outdated = issue !== props.issue || (turn.archived && turn.archived.generation !== props.generation)
  const [comparing, setComparing] = useState(false)
  return <article className="chat-turn">
    <div className="chat-user">{instruction.label}</div>
    <div className="chat-reply">
      <div className="chat-meta">{instruction.action === 'compare' ? '本机比较 · 不计次数' :
        asking ? 'DeepSeek · 提问 · ' + turn.range :
        statistics ? (turn.simulated ? '本机模拟' : 'DeepSeek') + ' · 走势分析 · ' + turn.range :
          (turn.simulated ? '模拟组合' : 'DeepSeek 组合') + ' · 第 ' + issue + ' 期'}</div>
      {ticket && <Numbers pick={ticket} />}
      {asking ? <>
        {ticket && constraints(instruction) && <p>{constraints(instruction)}。</p>}
        <p className="chat-answer">{answer}</p>
        <p className="chat-caution">基于 {statistics?.sample_size} 期已核实样本。AI 回答可能有误，历史统计不能提高中奖概率。</p>
      </> : <p>{ticket && (constraints(instruction) || (turn.memory ? '本次未手动指定号码' : '没有指定必选或排除号码')) + '。'}{answer}</p>}
      {ticket && <>
        {turn.memory && <p className="memory-used">{turn.memory}</p>}
        {outdated ? <p className="chat-readonly">原期记录，仅供查看</p> : <div className="chat-card-actions">
          <button className="primary" disabled={props.paused} onClick={() => props.onPlace(turn)}>放到图上</button>
          {!turn.archived && <button disabled={props.disabled} onClick={() => props.again(turn)}><RefreshCw size={13} />再生成</button>}
          <button aria-expanded={comparing} onClick={() => setComparing(!comparing)}>对比已存</button>
        </div>}
        {comparing && <p role="status">{compareTickets(props.saved, ticket)}</p>}
      </>}
      {statistics && <FrequenciesTable stats={statistics} />}
    </div>
  </article>
}

const shortcuts = [
  ['complete', Sparkles], ['suggest', RefreshCw], ['analyze', ChartNoAxesColumn], ['compare', Layers],
] as const

export function AssistantChat(props: Props) {
  const { issue, history, rowLabel, draft, turns, pending, disabled, onClose } = props
  const dialog = useRef<HTMLDialogElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const filled = complete(draft.pick)
  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  useLayoutEffect(() => {
    const viewport = list.current!
    viewport.scrollTop = viewport.scrollHeight
  }, [turns, pending])

  const summary = describe(draft.pick) || '暂未选号'
  return <dialog className="assistant-chat" aria-label="拾彩选号助手" ref={dialog}
    onCancel={event => { event.preventDefault(); onClose() }}
    onClick={event => { if (event.target === dialog.current) onClose() }}>
    <div className="chat-sheet">
      <header>
        <span className="chat-icon"><Sparkles size={20} /></span>
        <h2>拾彩助手</h2><span className="chat-badge">{props.mode}</span>
        <button className="icon-button" type="button" aria-label="关闭助手" onClick={onClose}><X size={19} /></button>
      </header>
      {props.navigation}
      {props.preferences}
      <div className="chat-context">
        <strong>第 {issue} 期</strong><span>当前 {history.length} 期</span>
        {!!history.length && <span>{history[0].code} – {history.at(-1)!.code}</span>}
        <div>{rowLabel} · {summary}</div>
      </div>
      <div ref={list} className="chat-log" role="log" aria-label="本页对话" tabIndex={0}>
        {props.earlier}
        {props.archived?.map(turn => <Reply key={'old-' + turn.archived!.version} turn={turn} props={props} />)}
        {!props.archived?.length && <div className="chat-welcome">
          <h3>想怎么选这一注？</h3>
          {props.mode === 'DeepSeek 试用'
            ? <p>可以直接提问，试试「根据近 10 期走势选一注，并说明理由」。每次只回答当前问题，不读取上文。</p>
            : <p>我可以补齐试选、统计当前走势，也能比较本期号码单。先看建议，点「放到图上」再编辑。</p>}
          <p>试试「保留红球 08、16，排除蓝球 05」。{props.navigation
            ? props.temporary ? '号码先放进独立行，只有确认的选注会保存。' : '账号保存选号指令和回复，本机比较不存档。'
            : '对话只在本页保留。'}</p>
          {props.mode === 'DeepSeek 试用' && <p>使用 DeepSeek 会产生 API 费用，每次发送前都会请你确认。比较只在本机完成。</p>}
        </div>}
        {turns.map((turn, index) => <Reply key={index} turn={turn} props={props} />)}
        {pending && <article className="chat-turn"><div className="chat-user">{pending}</div>
          <div className="chat-thinking" role="status">正在核实本次请求…</div>
        </article>}
      </div>
      <form className="chat-compose" onSubmit={event => { event.preventDefault(); props.onSubmit() }}>
        <div className="chat-credit">
          <strong>{props.remaining}</strong>{props.reload}
          <span>成功请求计 1 次，比较免费</span>
        </div>
        {(props.notice || props.blocked || props.paused) && <div className="chat-notice" role="status">
          {props.notice || props.blocked || '请先完成操作或核实当前期次。'}
        </div>}
        <div className="chat-commands" role="group" aria-label="快捷指令">
          {shortcuts.map(([action, Icon]) => <button type="button" key={action}
            disabled={action === 'compare' ? props.paused || !!pending : disabled || (action === 'complete' && filled)}
            onClick={() => props.onSubmit(action)}>
            <Icon size={14} />{prompts[action]}
          </button>)}
        </div>
        <div className="chat-input">
          <textarea rows={2} maxLength={256} aria-label="输入选号指令" value={props.text}
            placeholder={props.mode === 'DeepSeek 试用' ? '询问走势或描述选号需求，请勿输入隐私信息' : '输入指令，例如「分析最近这一段」'} autoComplete="off"
            onChange={e => props.input(e.currentTarget.value)} onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                if ((!disabled || props.localCommand) && props.text.trim()) props.onSubmit()
              }
            }} />
          <button aria-label="发送指令" disabled={(disabled && !props.localCommand) || !props.text.trim()}><ArrowUp size={20} /></button>
        </div>
        <small>开奖具有随机性，历史统计不代表未来概率。</small>
      </form>
    </div>
  </dialog>
}
