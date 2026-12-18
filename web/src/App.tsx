import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ChartSpline, Check, CircleHelp, History, NotebookPen, Plus, RefreshCw, RotateCcw, ShieldCheck, Star, Tickets,
} from 'lucide-react'
import type { DrawDataset, ReadonlyDataset } from './data/draws'
import type { ChartSpotlight } from './domain/chartSpotlight'
import type { Entry } from './domain/book'
import { hasResult } from './domain/draw'
import { createHistory } from './domain/picker'
import { toTicket, type Ticket } from './domain/tickets'
import { BookDialog, BookShelf, type BookView } from './features/BookPanel'
import { TrialFavorites } from './features/TrialFavorites'
import { useBook, type BookControls } from './features/useBook'
import { useAccountBook, usePersonalRecords } from './features/useAccountBook'
import { AccountHistory } from './features/AccountHistory'
import { SelectionBar } from './features/SelectionBar'
import { usePicker } from './features/usePicker'
import { useCandidateRows } from './features/useCandidateRows'
import { Numbers } from './features/Numbers'
import { Dialog, PreviewDialog, type Panel } from './features/PreviewDialog'
import { useAnalysis } from './features/useAnalysis'
import { TrendChart } from './features/TrendChart'
import { AnalysisArchive } from './features/AnalysisArchive'
import type { IssueSession } from './features/LiveDraws'
import { PastSheets } from './features/PastSheets'
import { replayEnabled } from './replayEnabled'
import { accountEnabled as account, assistantEnabled, assistantSource, conversations, live, personal } from './trialModes'
import { LiveUpdate } from './features/LiveUpdate'

const guest = import.meta.env.MODE === 'guest'
const Assistant = conversations ? lazy(() => import('./features/ConversationTrial'))
  : assistantEnabled ? lazy(() => import('./features/AssistantTrial').then(m => ({ default: m.AssistantTrial }))) : null
const useRows = assistantEnabled ? useCandidateRows : () => undefined
const useWorkspaceBook = account ? useAccountBook : useBook
const useWaitingRecords = account ? usePersonalRecords : () => undefined
const beijingTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: live ? 'short' : 'medium', hour12: false,
})

function DrawStatus({ data, session, refresh, fillExample, openReplay }: AppProps & {
  refresh: () => void; fillExample?: () => void; openReplay?: () => void
}) {
  const waiting = data.history.filter(d => d.resultState === 'pending')
  const review = data.history.filter(d => d.resultState === 'review')
  return <div className="draw-status">
    {data.next ? <strong>{session?.locked ? '原期记录' : live ? '预计下期' : '当前试选'} 第 {data.next.code} 期</strong> :
      <strong>下期安排待核实，暂停确认。试选和标记不会自动保存。</strong>}
    {waiting.length > 0 && <span>第 {waiting.map(d => d.code).join('、')} 期已截止，等待官方结果</span>}
    {review.length > 0 && <span>第 {review.map(d => d.code).join('、')} 期核验中</span>}
    <span className="draw-source">
      {live && data.next ? <time dateTime={data.next.date}>预计开奖日 {data.next.date} · </time> :
        data.latest && <time dateTime={data.latest.date}>{live ? '上次开奖日' : '开奖日'} {data.latest.date} · </time>}
      数据版本 {data.generation}
    </span>
    {data.next && data.cutoffAt && <time dateTime={data.cutoffAt} className="cutoff-time">
      {live ? '个人选号截止' : guest ? '选号记录截止' : data.source === 'sample' && !session?.trial ? '模拟截止' : '截止'} {beijingTime.format(new Date(data.cutoffAt))}（北京时间）
    </time>}
    {replayEnabled && openReplay && <button onClick={openReplay}><RotateCcw size={14} />历史回放</button>}
    {!guest && fillExample && <button className="trial-example" onClick={fillExample}>填入示例</button>}
    {!guest && session?.trial ? <button disabled={session.checking || session.locked} onClick={session.trial.advance}>
      <RefreshCw size={14} />{session.trial.label}
    </button> : (data.next || !session?.proceed) && <button onClick={refresh}
      aria-busy={session?.checking} title={data.serverNow ? '上次核实时间 ' + beijingTime.format(new Date(data.serverNow)) : undefined}>
      <RefreshCw size={14} />{data.next ? '核实期次' : '重新读取'}</button>}
  </div>
}

type AppProps = { data: ReadonlyDataset; retry?: () => void; session?: IssueSession }

export function App({ data, retry, session }: AppProps) {
  return data.next
    ? <IssueWorkspace data={{ ...data, next: data.next }} session={session} />
    : <Workspace data={data} retry={retry} session={session} />
}

// Mount the persistent book only for a known issue. A trial must never open another issue's drafts.
function IssueWorkspace({ data, session }: { data: DrawDataset; session?: IssueSession }) {
  const controls: BookControls = useWorkspaceBook(data, session)
  return <Workspace key={controls.remote ? session?.identity?.csrf : 'device'} data={data} controls={controls} session={session} />
}

function Workspace({ data, controls, retry, session }: AppProps & { controls?: BookControls }) {
  const { history, next, latest } = data
  const waitingRecords = useWaitingRecords(!next ? session?.identity?.sync : undefined)
  const bookmark = session?.bookmark
  const temporary = !next && bookmark?.temporary?.lastCode === history.at(-1)?.code
    ? bookmark?.temporary : undefined
  const analysis = useAnalysis(history, next?.code ?? null,
    bookmark && { ...bookmark, marks: temporary?.marks }, controls?.remote?.analysis)
  const { editor, dispatch: dispatchMarks } = analysis
  const [focus, setFocus] = useState(false)
  const [panel, setPanel] = useState<Panel | BookView | 'archive' | 'trialFavorites' | 'replay' | null>(null)
  const identity = session?.identity?.csrf
  const trialOwner = useRef(identity)
  const [trial, setTrial] = useState(() => temporary?.draft ?? createHistory())
  const waiting = !next
  useLayoutEffect(() => {
    // An open editor or export preview can contain private numbers from the old session.
    setPanel(current => typeof current === 'object' || current === 'trialFavorites' || current === 'archive' ? null : current)
    if (waiting && trialOwner.current && trialOwner.current !== identity) {
      setTrial(createHistory())
      dispatchMarks({ type: 'load', marks: [] })
    }
    trialOwner.current = identity
  }, [identity, waiting, dispatchMarks])
  const [pastOpen, setPastOpen] = useState(false)
  const saved = controls?.book.picks ?? []
  const [message, setMessage] = useState('')
  const timer = useRef<number | undefined>(undefined)
  const changeDraft = controls?.change ?? setTrial
  const main = controls?.history ?? trial
  const blocked = !!controls?.blocked || !!controls?.locked
  const accessible = !conversations || (identity && controls?.remote)
  const scope = Assistant && accessible && next && data.source === assistantSource && !session?.locked
    ? next.code + ':' + data.generation + ':' + (identity ?? '') : ''
  const [spotlight, setSpotlight] = useState<ChartSpotlight>()
  const [returnSignal, setReturnSignal] = useState(0)
  useLayoutEffect(() => {
    setSpotlight(undefined)
  }, [scope, analysis.history[0]?.code, analysis.history.at(-1)?.code, editor.tool])
  const candidates = useRows(scope, main, changeDraft, blocked, notify)
  const rows = scope ? candidates : undefined
  const picker = usePicker(rows?.history ?? main, rows?.change ?? changeDraft,
    blocked || !!spotlight, !!panel || !!editor.tool || pastOpen || !!spotlight, notify)

  const saving = controls?.status === 'saving' || controls?.blocked || analysis.status === 'saving'
  const unsaved = controls?.dirty || (!controls && (picker.started || picker.hasRules)) ||
    (editor.marks.length > 0 && ['temporary', 'conflict', 'unavailable'].includes(analysis.status))
  const report = session?.report
  useLayoutEffect(() => {
    report?.(saving ? 'saving' : unsaved ? 'unsaved' : null)
  }, [report, saving, unsaved])

  useEffect(() => () => window.clearTimeout(timer.current), [])
  useEffect(() => {
    const leave = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !panel && !pastOpen && !editor.tool) setFocus(false)
    }
    window.addEventListener('keydown', leave)
    return () => window.removeEventListener('keydown', leave)
  }, [panel, pastOpen, editor.tool])

  function notify(text: string) {
    window.clearTimeout(timer.current)
    setMessage(text)
    if (text) timer.current = window.setTimeout(() => setMessage(''), 2600)
  }

  async function addTicket() {
    if (!controls) return
    const id = rows?.active
    const error = id
      ? await controls.confirmCandidate?.(picker.draft) ?? '当前模式无法保存候选'
      : await controls.confirm()
    if (error) return notify(error)
    if (id) rows.remove(id)
    picker.changeMode('pick')
    notify('已加入本期号码单')
  }

  function review(item: Entry | Ticket) {
    setPanel(null)
    if (controls?.locked) return notify('原期已锁定，请在新一期使用收藏')
    if (rows?.active || picker.started || picker.hasRules) {
      return notify(controls ? '已有试选或规则，请先清空或加入号码单' : '已有试选或规则，请先清空后再使用')
    }
    setSpotlight(undefined)
    if (editor.tool) analysis.dispatch({ type: 'tool', tool: null })
    picker.changeMode('pick')
    changeDraft(createHistory(item, 'origin' in item ? item.origin : 'manual'))
    requestAnimationFrame(() => document.querySelector('.picker')?.scrollIntoView({ block: 'center', inline: 'nearest' }))
  }

  function refresh() {
    if (next) return session?.refresh()
    if ((picker.started || picker.hasRules || editor.marks.length || editor.start) &&
      !window.confirm('重新读取会清除本页的临时试选和标记。继续吗？')) return
    retry?.()
  }

  const bookProps = controls && next ? {
    controls: rows?.active ? { ...controls, history: rows.history } : controls,
    show: setPanel, review, next, demo: data.source !== 'snapshot',
  } : null
  const example = guest ? undefined : session?.trial?.example
  const fillExample = example && controls && !controls.blocked && !controls.locked &&
    !saved.length && !picker.started && !picker.hasRules ? () => review(example) : undefined
  const close = () => setPanel(null)
  return (
    <div className={'app' + (focus ? ' focused' : '')}>
      <header className="site-head">
        <div className="shell flex items-center">
          <div className="brand flex items-center"><img src="/shicai.svg" alt="" />拾彩</div>
          <nav className="flex items-stretch" aria-label="主导航">
            <a href="#chart" aria-current="page" aria-label="走势选号"><ChartSpline /><span>走势<span className="nav-extra">选号</span></span></a>
            <button onClick={() => setPanel('history')} aria-label="开奖历史"><History /><span>开奖<span className="nav-extra">历史</span></span></button>
            <button onClick={() => setPanel('archive')} aria-label="分析记录" disabled={analysis.status === 'saving' || analysis.status === 'loading'}>
              <NotebookPen />分析记录
            </button>
            {bookProps ? <button onClick={() => setPanel({ page: 'tickets' })}><Tickets /><span><span className="nav-prefix">本期</span>号码单</span>
              {saved.length > 0 && <span className="count">{saved.length}</span>}</button> :
              guest ? <a href="/readonly.html" target="_blank" rel="noopener" aria-label="本机号码单">
                <Tickets /><span><span className="nav-prefix">本机</span>号码单</span></a> :
              !live && <a href="/" target="_blank" rel="noopener"><Tickets />选号演示</a>}
          </nav>
          <div className="utility ml-auto flex items-center">
            <button className="guide-button" onClick={() => setPanel('guide')} aria-label="使用指南"><CircleHelp size={17} /><span>使用指南</span></button>
            <span className="demo"><i />{personal ? '个人模式' : guest ? '历史快照' :
              session?.trial ? '跨期演练' : data.source === 'snapshot' ? '历史快照' : '演示模式'}</span>
            {!personal && session?.accountAnchor && <span className="account-anchor" ref={session.accountAnchor} />}
          </div>
        </div>
      </header>

      <main className="shell" id="chart">
        <div className="overview flex items-center justify-between">
          <h1>双色球走势图</h1>
          <div className="latest flex items-center">
            <span className="latest-label">{data.source === 'snapshot' ? '最近收录' : '最新开奖'}</span>
            {latest && hasResult(latest) ? <>
              <button onClick={() => setPanel('history')} title="查看开奖历史">第 {latest.code} 期</button>
              <Numbers pick={latest} />
            </> : <span>暂无已核实的开奖结果</span>}
          </div>
        </div>
        {live ? <LiveUpdate data={data} refresh={session?.refresh} /> : personal && <div className="personal-note">
          <ShieldCheck size={16} aria-hidden />
          <span><strong>演示数据</strong> · 个人记录保存在这台电脑上。</span>
          <span className="migration-anchor" ref={session?.accountAnchor} />
        </div>}
        {data.source !== 'offline' && <>
          <DrawStatus data={data} session={session} refresh={refresh} fillExample={fillExample}
            openReplay={session?.replay && history.some(hasResult) ? () => setPanel('replay') : undefined} />
          {session?.message && <div className="issue-notice" data-testid="issue-notice" role="alert">
            <span>{session.message}</span>
            {guest && next && !session.proceed &&
              <a href="/readonly.html" target="_blank" rel="noopener" className="shrink-0 font-semibold underline underline-offset-4">本机号码单</a>}
            {session.proceed && <button onClick={session.proceed}>继续切期</button>}
          </div>}
          <PastSheets data={data} controls={controls?.remote ? undefined : controls} session={session} onOpenChange={setPastOpen} />
          {account && !next && identity && waitingRecords && <>
            <AccountHistory key={identity} csrf={identity} sync={waitingRecords.sync} history={history} demo={data.source !== 'snapshot'} />
            {waitingRecords.notice}
          </>}
        </>}

        <TrendChart spotlight={spotlight} onClearSpotlight={() => setSpotlight(undefined)}
          onBackToAssistant={() => { setSpotlight(undefined); setReturnSignal(value => value + 1) }}
          analysis={analysis} history={history} next={next} picker={picker}
          rows={rows && {
            main: rows.main, active: rows.active, candidates: rows.candidates,
            focus: id => { rows.focus(id); picker.changeMode('pick') },
            choose: (id, color, n) => rows.choose(id, color, n, picker.mode),
          }}
          focus={focus} toggleFocus={() => setFocus(!focus)} />

        {controls?.destinations}
        <SelectionBar picker={picker} paused={!!spotlight || !!editor.tool || !!controls?.blocked} code={next?.code ?? null}
          issueLocked={controls?.locked} title={rows?.label}>
          {next ? <button className="primary" disabled={!!spotlight || controls?.readonly || controls?.remote?.unavailable} onClick={addTicket}>
            {picker.filled ? <Check size={18} /> : <Plus size={18} />}{controls?.remote?.confirmLabel ?? '加入号码单'}
          </button> : <button className="secondary" onClick={() => setPanel('trialFavorites')}>
            <Star size={16} />常用号码</button>}
        </SelectionBar>
        {Assistant && next && rows && <Suspense fallback={null}>
          <Assistant key={scope} onSpotlight={live && personal ? setSpotlight : undefined} returnSignal={returnSignal} issue={next.code} generation={data.generation}
            previousCode={next.gapBefore ? null : next.previousCode}
            csrf={identity} switchTemporary={rows.switchTemporary} clearReadOnlyRows={rows.clearReadOnlyRows}
            activeReadOnly={rows.activeReadOnly}
            fromIssue={analysis.history[0].code} toIssue={analysis.history.at(-1)!.code}
            draft={picker.draft} paused={picker.blocked || !!session?.readonly || !!controls?.remote?.unavailable ||
              analysis.status === 'loading' || !!editor.tool}
            history={analysis.history} allHistory={history} saved={saved} rowLabel={rows.label} active={rows.active}
            changed={session?.assistantChanged} onRemove={() => {
              if (rows.active) rows.remove(rows.active)
              picker.changeMode('pick')
            }} onPlace={(ticket, draft, usedTemporaryMemory) => {
              try { session?.guard(next.code) } catch { return '当前期次已变化，请重新核实。' }
              const error = Array.isArray(ticket) ? rows.placeBatch(ticket, draft, usedTemporaryMemory)
                : rows.place(ticket, draft, usedTemporaryMemory)
              if (!error) {
                picker.changeMode('pick')
                requestAnimationFrame(() => document.querySelector('.picker[data-active=true]')?.scrollIntoView({
                  block: 'nearest', inline: 'nearest',
                }))
              }
              return error
            }} />
        </Suspense>}
        {bookProps && <BookShelf key={controls?.remote ? identity : 'device'} {...bookProps} />}
      </main>
      <footer><ShieldCheck size={14} />{guest || data.source === 'snapshot' ? '开奖结果以官方公告为准' : '演示数据仅供体验'}，开奖具有随机性，请理性购彩</footer>
      {message && !panel && <div role="status" className="toast">{message}</div>}
      {panel === 'replay' ? replayEnabled && (
        <Dialog title="历史回放" close={close} className="replay-chooser">
          <form className="guide-body flex flex-col gap-4" onSubmit={e => {
            e.preventDefault()
            const code = new FormData(e.currentTarget).get('target')
            if (saving || typeof code !== 'string' || !history.some(d => d.code === code && hasResult(d))) return
            session?.replay?.(code, {
              source: data.source, connected: analysis.connected,
              startCode: analysis.history[0].code, endCode: analysis.history.at(-1)!.code,
              // A temporary selection can contain an account favorite. On
              // return the new workspace renders before session verification.
              temporary: !next && !(account && identity) && unsaved
                ? { lastCode: history.at(-1)!.code, draft: trial, marks: editor.marks } : undefined,
            })
          }}>
            {session?.replay ? <p>选择想回到的那一期。你可以先看往期走势、试选一注，再揭晓当期号码。</p>
              : <p role="alert">历史回放暂不可用，请关闭窗口返回当期。</p>}
            {!next && unsaved && <p>{account && identity
              ? '进入回放会清除本页的临时试选和标记，已保存的记录不受影响。'
              : '当前临时试选和标记只保留在本页。刷新页面或期次变化后无法恢复。'}</p>}
            <label className="flex items-center gap-4">目标期
              <select className="min-w-0 flex-1 rounded-lg border border-stone-200 p-3" name="target" required>
                {history.filter(hasResult).reverse().map(d =>
                  <option value={d.code} key={d.code}>第 {d.code} 期 · {d.date}</option>)}
              </select>
            </label>
            <button className="primary" disabled={saving || !session?.replay || !history.some(hasResult)}>开始回放</button>
          </form>
        </Dialog>
      ) : panel === 'archive' ? <AnalysisArchive data={data} close={close} sync={controls?.remote?.analysis ?? waitingRecords?.analysis}
        unsaved={analysis.status === 'unavailable' || analysis.status === 'conflict'} /> :
        panel === 'trialFavorites' ? <TrialFavorites current={toTicket(picker.draft.pick)} review={review} close={close}
          personal={waitingRecords} /> :
          typeof panel === 'string' && <PreviewDialog panel={panel} data={data} close={close} />}
      {bookProps && panel && typeof panel !== 'string' && <BookDialog {...bookProps} view={panel} close={close} />}
    </div>
  )
}
