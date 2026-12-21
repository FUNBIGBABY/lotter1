import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrowUp, ChartNoAxesColumn, ChevronDown, Layers, RefreshCw, Reply as ReplyIcon, SlidersHorizontal, Sparkles, X } from 'lucide-react'
import type { components } from '../data/api.generated'
import { live, personal, unifiedEntry } from '../trialModes'
import { compareTickets, constraints, describe, prompts, type Command, type Instruction } from '../domain/assistantCommands'
import type { ConditionEvidence } from '../domain/assistantContext'
import type { PlanGapNotice } from '../domain/conditionPlan'
import { describeEdit, referenceCounts, type Reference } from '../domain/assistantFollow'
import { agentTextLimit } from '../domain/assistantQuestion'
import { historyContext } from '../domain/historyContext'
import { HistoryEvidence } from './HistoryEvidence'
import { SolveEvidence } from './SolveEvidence'
import { complete, digits } from '../domain/chart'
import type { Draw } from '../domain/draw'
import type { Draft } from '../domain/picker'
import type { Ticket } from '../domain/tickets'
import type { Plan } from '../domain/planRecall'
import { PlanChangeActions } from './PlanChanges'
import type { TrendQuery } from '../domain/trendQuery'
import type { Bounds } from '../domain/liveAnalysis'
import type { PeriodComparison } from '../domain/periodComparison'
import { PeriodComparisonCard } from './PeriodComparison'
import { VerifiedAnalysis } from './VerifiedAnalysis'
import { TicketFacts } from './TicketFacts'
import { Numbers, type InspectBall } from './Numbers'
import { ReplyControls } from './ReplyControls'
import type { useReplyView } from './useReplyView'
import { BatchOptions, BatchResults } from './BatchPicks'
import { LocalTrendCard } from './TrendExplorer'
import { StrategyCard } from './StrategyCard'
import type { StrategyTurn, useStrategies } from './useStrategies'

type Frequencies = components['schemas']['DrawFrequencies']
export type Turn = {
  plan?: Plan
  temporaryGroup?: number
  toolResult?: components['schemas']['ToolResult']
  historyResult?: components['schemas']['HistoryResult']
  solveResult?: components['schemas']['SolveResult']
  conditionEvidence?: ConditionEvidence
  historySnapshot?: { issue: string; generation: number }
  localRank?: boolean
  simulated: boolean | null
  memory?: string
  archived?: { issue: string; generation: number; version: number }
  instruction: Instruction
  version: number
  range: string
  bounds?: Bounds
  answer: string
  ticket: Ticket | null
  tickets?: Ticket[]
  statistics?: Frequencies
  reference?: Reference
}

export type ChatEntry = Turn | StrategyTurn | { label: string; local: TrendQuery } | { label: string; periods: PeriodComparison }

type Props = {
  view: ReturnType<typeof useReplyView>
  planReview?: ReactNode
  entryPreview?: string
  changeBusy?: boolean
  onChangePlan?: (action: 'edit' | 'undo' | 'compare', turn: Turn) => void
  groups?: Map<string, number>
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
  turns: readonly ChatEntry[]
  allHistory: readonly Draw[]
  localPreview: boolean
  historyPreview?: boolean
  solvePreview?: number
  canSolve?: boolean
  onPlan?: () => void
  planning?: boolean
  strategies: ReturnType<typeof useStrategies>
  strategyPreview: boolean
  batchPreview?: number
  onStats: () => void
  onCheck: (ticket: Ticket) => void
  pending: string
  remaining: string
  agent?: ReactNode
  direct?: ReactNode
  reload: ReactNode
  notice: string | PlanGapNotice
  blocked: string
  paused: boolean
  disabled: boolean
  text: string
  quote?: Reference
  select: (reference: Reference | null) => void
  input: (text: string) => void
  onClose: () => void
  onSubmit: (command?: Command) => void
  onPlace: (turn: Turn, choice?: Ticket | Ticket[]) => void
  onBatch: (count: number, keep: boolean) => void
  withPreferences: boolean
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
  const { instruction, ticket, tickets, statistics, answer, toolResult, historyResult } = turn
  const revised = tickets && turn.plan && turn.plan.revision > 1
  const sample = useMemo(() => historyContext(turn, { issue: props.issue, generation: props.generation }, props.allHistory),
    [turn, props.issue, props.generation, props.allHistory])
  const reference = toolResult?.task === 'explain_ticket' ? instruction.follow?.reference : turn.reference
  const asking = instruction.action === 'ask'
  const original = instruction.follow?.reference.candidate
  const counts = asking && !ticket && original && statistics && referenceCounts(original, statistics)
  const issue = turn.archived?.issue ?? props.issue
  const outdated = issue !== props.issue || (turn.archived && turn.archived.generation !== props.generation)
  const [comparing, setComparing] = useState(false)
  const picks = ticket ? [ticket] : tickets
  const target = props.view.target?.turn === turn ? props.view.target : undefined
  const [compact, setCompact] = useState(!!instruction.numbersOnly)
  useLayoutEffect(() => {
    if (target?.compact != null) setCompact(target.compact)
  }, [target])
  const inspect = !outdated && !turn.memory && props.view.highlight
    ? (position: number): InspectBall => (color, number) =>
      props.view.highlight?.(turn, { position, color, number }, compact)
    : undefined
  const controls = live && personal && picks && !outdated && <ReplyControls picks={picks} inspect={!!inspect}
    compact={compact} toggle={() => setCompact(!compact)} />
  return <article className="chat-turn" data-reply-target={target ? true : undefined}>
    <div className="chat-user">{instruction.label}</div>
    {compact && picks && !outdated ? <div className="chat-reply reply-compact">
      {picks.map((pick, i) => <div key={i}><Numbers pick={pick} inspect={inspect?.(i + 1)} /></div>)}
      {controls}
    </div> :
    <div className="chat-reply">
      <div className="chat-reply-header">
        <div className="chat-meta">{turn.localRank ? '本机按频次取号 · 不计次数 · ' + turn.range :
          instruction.action === 'compare' ? '本机比较 · 不计次数' :
          revised ? '本机改号 · 免费 · ' + turn.range :
          turn.solveResult ? (instruction.solve?.interpretation ? 'AI 理解条件 · 本机选号 · ' : '条件选号 · ') + turn.range :
          historyResult ? 'DeepSeek · 历史分析' :
          asking ? 'DeepSeek · ' + (instruction.follow ? '追问' : '提问') + ' · ' + turn.range :
          instruction.action === 'analyze' ? (turn.simulated ? '本机模拟' : 'DeepSeek') + ' · 走势分析 · ' + turn.range :
            (turn.simulated ? '模拟组合' : 'DeepSeek 组合') + ' · 第 ' + issue + ' 期'}</div>
        {props.mode === 'DeepSeek 试用' && reference && !outdated &&
          <button type="button" className="chat-follow" aria-label="追问" aria-pressed={props.quote === reference}
            disabled={props.paused || !!props.pending} onClick={() => props.select(reference)}>
            <ReplyIcon size={14} />追问
          </button>}
      </div>
      {turn.plan && <div className="plan-version">
        {props.groups?.has(turn.plan.set_id) ? '第 ' + props.groups.get(turn.plan.set_id) + ' 组' : '会话方案'}
        {' · 第 ' + turn.plan.revision + ' 版'}
        {turn.plan.parent_revision && ' · 由第 ' + turn.plan.parent_revision + ' 版修改'}
        {tickets && ' · ' + tickets.length + ' 注'}
      </div>}
      {toolResult && <p className="agent-tool-result">
        第 {issue} 期
        {toolResult.previous_issue && ' · 排除上期 ' + toolResult.previous_issue}
        {toolResult.task === 'explain_ticket' ? ' · 只读解释' : ' · 已本机验算'}
        {' · 模型请求 ' + toolResult.requests + ' 次'}
        {toolResult.fallback && ' · 本机说明'}
      </p>}
      {ticket && <Numbers pick={ticket} inspect={inspect?.(1)} />}
      {tickets && <>
        <BatchResults tickets={tickets} saved={props.saved} inspect={inspect} outdated={!!outdated} paused={props.paused || !!props.pending}
          disabled={props.disabled} place={choice => props.onPlace(turn, choice)}
          again={turn.archived || revised ? undefined : () => props.again(turn)} />
        {props.onChangePlan && !turn.memory && <PlanChangeActions turn={turn} editable={!outdated}
          busy={!!props.changeBusy} onAction={props.onChangePlan} />}
        {turn.memory && <p className="memory-used">{turn.memory}</p>}
        {constraints(instruction) && <p>{constraints(instruction)}。</p>}
      </>}
      {controls}
      {asking ? <>
        {instruction.follow?.edit && <p className="chat-edit">{describeEdit(instruction.follow.edit)}</p>}
        {ticket && constraints(instruction) && <p>{constraints(instruction)}。</p>}
        {historyResult ? <>
          {!historyResult.fallback && <p className="chat-answer">{answer.split('\n').slice(1).join('\n')}</p>}
          <HistoryEvidence result={historyResult} outdated={!sample} rows={sample?.rows} baseline={sample?.baseline} />
          <details className="chat-stats"><summary>查看本机结论<ChevronDown size={15} /></summary>
            <p>{answer.split('\n')[0]}</p></details>
        </> : <p className="chat-answer">{answer}</p>}
        {turn.solveResult && statistics && <SolveEvidence result={turn.solveResult}
          tickets={tickets ?? (ticket ? [ticket] : [])} stats={statistics} />}
        {live && !historyResult && !turn.solveResult && !outdated && turn.bounds && statistics && <VerifiedAnalysis rows={props.allHistory}
          bounds={turn.bounds} verified={statistics.sample_size} />}
        {counts && <table className="chat-reference-counts">
          <caption>本次统计 · 引用号码</caption>
          <thead><tr>{counts.map(({ label }) => <th key={label} scope="col">{label}</th>)}</tr></thead>
          <tbody><tr>{counts.map(({ label, count }) => <td key={label}>{count}次</td>)}</tr></tbody>
        </table>}
        <p className="chat-caution">{!historyResult && '基于 ' + statistics?.sample_size + ' 期已核实样本。'}
          {!revised && turn.solveResult?.requests !== 0 && 'AI 回答可能有误，'}历史统计不能提高中奖概率。</p>
      </> : <p>{ticket && !turn.localRank && (constraints(instruction) || (turn.memory ? '本次未手动指定号码' : '没有指定必选或排除号码')) + '。'}{answer}</p>}
      {live && (ticket || tickets) && <TicketFacts tickets={ticket ? [ticket] : tickets!} stats={statistics} />}
      {ticket && <>
        {turn.memory && <p className="memory-used">{turn.memory}</p>}
        {outdated ? <p className="chat-readonly">原期记录，仅供查看</p> : <div className="chat-card-actions">
          <button className="primary" disabled={props.paused} onClick={() => props.onPlace(turn)}>放到图上</button>
          {!turn.archived && !turn.localRank && <button disabled={props.disabled} onClick={() => props.again(turn)}><RefreshCw size={13} />再生成</button>}
          <button aria-expanded={comparing} onClick={() => setComparing(!comparing)}>对比已存</button>
          <button disabled={props.paused || !!props.pending} onClick={() => props.onCheck(ticket)}>查历史</button>
        </div>}
        {comparing && <p role="status">{compareTickets(props.saved, ticket)}</p>}
      </>}
      {!historyResult && statistics && (asking || instruction.action === 'analyze') && <FrequenciesTable stats={statistics} />}
    </div>}
  </article>
}

const shortcuts = [
  ['complete', Sparkles], ['suggest', RefreshCw], ['analyze', ChartNoAxesColumn], ['compare', Layers],
] as const

export function AssistantChat(props: Props) {
  const { issue, history, rowLabel, draft, turns, pending, disabled, onClose } = props
  const dialog = useRef<HTMLDialogElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  const reviewing = !!props.planReview
  const [batchOpen, setBatchOpen] = useState(false)
  const filled = complete(draft.pick)
  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  useLayoutEffect(() => {
    const viewport = list.current!
    const target = props.view.target && viewport.querySelector('[data-reply-target] .chat-reply')
    if (target && !pending && !reviewing) {
      viewport.scrollTop += target.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 12
      return
    }
    const last = turns.at(-1)
    if (!pending && (reviewing || last && ('strategy' in last || 'periods' in last || (live && ('bounds' in last || 'tickets' in last && last.tickets))))) {
      const card = viewport.lastElementChild!
      // A long question can fill several screens. Start at the answer in that case.
      const reply = card.querySelector('.chat-reply')
      const target = reply && reply.getBoundingClientRect().top - card.getBoundingClientRect().top > viewport.clientHeight / 2
        ? reply : card
      viewport.scrollTop += target.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 12
    } else viewport.scrollTop = viewport.scrollHeight
  }, [turns, pending, reviewing, props.view.target])

  const summary = describe(draft.pick) || '暂未选号'
  const replyProps = { ...props, select(reference: Reference | null) {
    props.select(reference)
    field.current?.focus()
  } }
  return <dialog className="assistant-chat" aria-label="拾彩选号助手" ref={dialog}
    onCancel={event => { event.preventDefault(); onClose() }}
    onClickCapture={event => {
      // The first click can dismiss a modal. Its second click may land on
      // a different chat button (or the backdrop) underneath the modal.
      if (unifiedEntry && event.detail > 1 && (event.target === dialog.current ||
          event.target instanceof Element && event.target.closest('button'))) {
        event.stopPropagation()
        event.preventDefault()
      }
    }}
    onClick={event => { if (event.target === dialog.current) onClose() }}>
    <div className={live ? 'chat-sheet live-chat' : 'chat-sheet'}>
      <header>
        <span className="chat-icon"><Sparkles size={20} /></span>
        <h2>拾彩助手</h2><span className="chat-badge">{personal && props.mode === 'DeepSeek 试用' ? 'DeepSeek' : props.mode}</span>
        <button className="icon-button" type="button" aria-label="关闭助手" onClick={onClose}><X size={19} /></button>
      </header>
      {props.navigation}
      {props.preferences}
      <div className="chat-context">
        <strong>第 {issue} 期</strong><span>当前 {history.length} 期</span>
        {!!history.length && <span>{history[0].code} – {history.at(-1)!.code}</span>}
        <div><span>{rowLabel} · {summary}</span>
          <button type="button" disabled={props.strategies.disabled} onClick={props.strategies.configure}>
            <SlidersHorizontal size={15} />策略选号
          </button>
          <button type="button" disabled={props.paused || !!pending || props.strategies.busy} onClick={props.onStats}>
            <ChartNoAxesColumn size={15} />走势统计
          </button>
        </div>
      </div>
      <div ref={list} className="chat-log" role="log" aria-label="本页对话" tabIndex={0}>
        {props.earlier}
        {props.archived?.map(turn => <Reply key={'old-' + turn.archived!.version} turn={turn} props={replyProps} />)}
        {live && !props.archived?.length && !turns.length && <div className="chat-welcome">
          <h3>想从哪段走势开始？</h3>
          <p>可直接指定近几期，不用先改图表。想精简回复，可说「给我一注，只给号码」。点球可在走势图上查看。</p>
          <div className="chat-ideas">
            {['对比近 10 期和前 10 期，哪些红球升温了？',
              '取近20期次数最多的6红1蓝，同频取小号',
              ...(props.canSolve ? ['给我五注，每注三奇三偶，和值95到105，任意两注最多重复两个红球，蓝球全部不同'] : []),
              ...(props.mode === 'DeepSeek 试用' ? ['请解读近 30 期的和值、跨度和重号',
                props.agent ? '参考近 20 期，避开上期给我一注' : '根据最近 20 期走势选一注，解释理由'] :
                ['最近 20 期红球 08 出现多少次？'])].map(idea =>
              <button type="button" key={idea} disabled={!!pending || !!props.text.trim()} onClick={() => {
                props.input(idea)
                field.current?.focus()
              }}>{idea}</button>)}
          </div>
          <p>对比、统计和按频次取号在本机完成，不计次数。{props.mode === 'DeepSeek 试用' &&
            (props.agent ? '请求 DeepSeek 按用量计费。生成一注后可追问「为什么这么选？」' : '请求 DeepSeek 按用量计费。可接着问「那换成近 30 期呢？」')}</p>
          {props.onPlan && <p>{unifiedEntry ? '可直接发送选号要求，也可点「AI 理解条件」。外发前先确认，核对条件后再在本机生成。'
            : '要求比较多时，输入后点「AI 理解条件」。先核对每条要求，再在本机生成。'}</p>}
          {props.agent && <p>比较后可问「让 AI 解读一下」，再问「那蓝球呢？」。每次解读前会确认范围和费用。</p>}
          <p>{props.temporary ? '临时对话不存档。' : '普通对话保存在本机，提问原文和免费统计不存档。'}</p>
          {props.navigation && <p>想看之前的号码，可以问「刚才那组第二注的蓝球是多少？」。本机回看不计费。</p>}
        </div>}
        {!live && !props.archived?.length && <div className="chat-welcome">
          <h3>想怎么选这一注？</h3>
          {props.mode === 'DeepSeek 试用'
            ? <p>试试「根据近 10 期走势选一注，并说明理由」。点「追问」可引用一条答复，也能直接说「把上一注的蓝球换成 07」。</p>
            : <p>我可以补齐试选、统计当前走势，也能比较本期号码单。先看建议，点「放到图上」再编辑。</p>}
          <p>试试「保留红球 08、16，排除蓝球 05」。{props.navigation
            ? props.temporary ? '号码先放进独立行，只有确认的选注会保存。' :
              personal ? '普通对话保存在这台电脑上，本机比较不存档。' : '账号保存选号指令和回复，本机比较不存档。'
            : '对话只在本页保留。'}</p>
          <p>试试「这次不要 08，比较三种选号策略」或「近 30 期红球 08 遗漏了几期」。本机策略和统计免费，不存档。</p>
          {props.mode === 'DeepSeek 试用' && <p>{personal
            ? 'DeepSeek 不限每日次数，工作区累计最多尝试 50 次。可在确认时选择本次对话内同类请求直接发送。'
            : '使用 DeepSeek 会产生 API 费用，每次发送前都会请你确认。比较只在本机完成。'}</p>}
        </div>}
        {turns.map((turn, index) => 'strategy' in turn
          ? <StrategyCard key={index} turn={turn} actions={props.strategies} check={props.onCheck} />
          : 'periods' in turn
          ? <PeriodComparisonCard key={index} label={turn.label} comparison={turn.periods} />
          : 'local' in turn
          ? <LocalTrendCard key={index} label={turn.label} query={turn.local} history={history} all={props.allHistory} />
          : <Reply key={index} turn={turn} props={replyProps} />)}
        {props.planReview}
        {pending && <article className="chat-turn"><div className="chat-user">{pending}</div>
          <div className="chat-thinking" role="status">{props.planning ? '正在整理条件，还没有生成号码…' : '正在核实本次请求…'}</div>
        </article>}
      </div>
      <form className="chat-compose" onSubmit={event => { event.preventDefault(); props.onSubmit() }}>
        <div className="chat-credit">
          <strong>{props.remaining}</strong>{props.reload}
          {props.agent}
          {props.entryPreview ? <div className="agent-preview">{props.entryPreview}</div> :
          props.solvePreview ? <div className="agent-preview">条件选号 · {props.solvePreview} 注 · 本机免费</div> :
          props.historyPreview ? <div className="agent-preview">AI 历史分析 · 确认后计费</div> :
          props.agent ? (props.batchPreview || props.strategyPreview || props.localPreview) &&
            <div className="agent-preview">{props.batchPreview ? props.batchPreview + ' 注 · 确认后请求 1 次' :
              props.strategyPreview ? '本机策略 · 不计次数' : '本机统计 · 不计次数'}</div> :
          <span>{props.batchPreview ? props.batchPreview + ' 注 · ' + (props.mode === 'DeepSeek 试用' ? '确认后计 1 次' : '本机模拟') :
            props.strategyPreview ? '本机策略 · 不计次数' :
            props.localPreview ? '本机统计 · 不计次数' : personal
              ? props.mode === 'DeepSeek 试用' ? '累计上限 50 次 · 跨日不重置' : '本机模拟 · 不计费'
              : '成功请求计 1 次，比较免费'}</span>}
        </div>
        {props.direct}
        {(props.notice || props.blocked || props.paused) && <div className="chat-notice" role="status">
          {typeof props.notice === 'string' ? props.notice || props.blocked || '请先完成操作或核实当前期次。' : <>
            {props.notice.summary}
            <div className="plan-gaps">
              <strong>以下原话未能核实</strong>
              {props.notice.gaps.map(quote => <div key={quote} data-testid="plan-gap">「{quote}」</div>)}
              如需重试，请点「AI 理解条件」重新确认。
            </div>
          </>}
        </div>}
        <div className="chat-commands" data-planner={props.onPlan ? true : undefined} role="group" aria-label="快捷指令">
          {shortcuts.map(([action, Icon]) => <button type="button" key={action}
            aria-label={prompts[action]} disabled={action === 'compare' ? props.paused || !!pending : disabled || (action === 'complete' && filled)}
            onClick={() => props.onSubmit(action)}>
            <Icon size={14} /><span className="long-command">{prompts[action]}</span>
            {live && <span className="short-command">{{ complete: '补齐', suggest: '换一注', analyze: '分析', compare: '比较' }[action]}</span>}
          </button>)}
          {live && <button type="button" className="batch-open" disabled={disabled}
            onClick={() => setBatchOpen(true)}><Layers size={14} />多注选号</button>}
          {props.onPlan && <button type="button" className="plan-open" data-testid="plan-open"
            disabled={disabled} onClick={props.onPlan}><Sparkles size={14} />AI 理解条件</button>}
        </div>
        {props.quote && <div className="chat-quote">
          <ReplyIcon size={15} /><strong>引用</strong>
          <span>{props.quote.candidate ? describe(props.quote.candidate) : props.quote.answer}</span>
          <button type="button" aria-label="取消引用" onClick={() => replyProps.select(null)}><X size={16} /></button>
        </div>}
        <div className="chat-input">
          <textarea ref={field} rows={2} maxLength={props.agent ? agentTextLimit : 256} aria-label="输入选号指令" value={props.text} readOnly={props.planning}
            placeholder={props.mode === 'DeepSeek 试用' ? '询问走势或描述选号需求，请勿输入隐私信息' : '输入指令，例如「分析最近这一段」'} autoComplete="off"
            onChange={e => props.input(e.currentTarget.value)} onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                if ((!disabled || props.localCommand) && props.text.trim()) props.onSubmit()
              }
            }} />
          <button aria-label="发送指令" disabled={(disabled && !props.localCommand) || !props.text.trim()}><ArrowUp size={20} /></button>
        </div>
        <small>{props.agent && props.text.length >= 256 && props.text.length + '/' + agentTextLimit + ' · '}
          开奖具有随机性，历史统计不代表未来概率。</small>
      </form>
      {props.strategies.panel}
      {batchOpen && <BatchOptions draft={draft} paid={props.mode === 'DeepSeek 试用'} disabled={disabled}
        withPreferences={props.withPreferences} close={() => setBatchOpen(false)} submit={props.onBatch} />}
    </div>
  </dialog>
}
