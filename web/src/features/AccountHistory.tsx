import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { ArrowLeft, ChevronLeft, ChevronRight, History, LockKeyhole, RefreshCw, Tickets, Trash2 } from 'lucide-react'
import { historyRemoved, type SyncReplica } from '../data/syncReplica'
import { getHistory, getSheet, type AccountSheet } from '../data/sheetApi'
import { digits } from '../domain/chart'
import { hasResult, type Draw } from '../domain/draw'
import type { ExportSheet } from '../domain/exportSheet'
import { checkSheet } from '../domain/tickets'
import { Numbers } from './Numbers'
import { Dialog } from './PreviewDialog'
import { ResultStamp } from './ResultStamp'
import { ExportButtons, SheetPreview } from './SheetExport'
import { CheckedTicket } from './TicketCheck'
import { DeleteHistory } from './DeleteHistory'
import { personal, profileLabel } from '../trialModes'

const historyTitle = profileLabel + '历史'

type Props = { csrf: string; sync: SyncReplica; history: readonly Draw[]; demo?: boolean }
type Page = Awaited<ReturnType<typeof getHistory>>
type Summary = Page['items'][number]

function drawFor(item: Summary | AccountSheet, history: readonly Draw[]) {
  return history.find(draw => draw.code === item.code && draw.date === item.draw_date)
}

function stateLabel(draw?: Draw) {
  if (draw?.resultState === 'pending') return '等待开奖'
  if (draw?.resultState === 'review') return '结果核验中'
  if (draw?.resultState === 'verified' && draw.resultVersion && hasResult(draw)) {
    return draw.resultVersion > 1 ? '已更正' : '已开奖'
  }
  return '本页暂无结果'
}

function HistorySheet({ sheet, draw, demo, preview }: {
  sheet: AccountSheet; draw?: Draw; demo: boolean; preview: (value: ExportSheet) => void
}) {
  const matches = draw?.resultState === 'verified' && draw.resultVersion ? checkSheet(sheet, draw) : null
  return <div data-testid="account-history-sheet">
    <section className="past-outcome">
      <div className="outcome-heading">
        <strong>{matches ? (demo ? '模拟开奖号码' : '开奖号码') : '已截止 · ' + stateLabel(draw)}</strong>
        <time dateTime={sheet.draw_date}>开奖日 {sheet.draw_date}</time>
      </div>
      {draw && matches && <>
        <Numbers pick={draw} />
        <ResultStamp draw={draw} />
      </>}
    </section>
    <div className="past-summary">
      <div><strong>{matches ? '已核对' : '已确认'} {sheet.picks.length} 注 · 只读</strong>
        {matches && <small>实心球表示命中</small>}</div>
      <ExportButtons sheet={sheet} next={{ code: sheet.code, date: sheet.draw_date }}
        demo={demo} disabled={false} preview={preview} />
    </div>
    {sheet.picks.map((pick, i) => <div key={pick.id} data-testid="account-history-ticket">
      {matches ? <CheckedTicket pick={pick} index={i} hits={matches[i]} past /> :
        <div className="past-ticket"><span>第 {digits(i + 1)} 注</span><Numbers pick={pick} /></div>}
    </div>)}
  </div>
}

function HistoryDialog({ csrf, sync, history, demo = true, close }: Props & { close: () => void }) {
  const { items } = useSyncExternalStore(sync.subscribe, sync.getSnapshot)
  const [cursors, setCursors] = useState<string[]>([])
  const [page, setPage] = useState<Page | null>(null)
  const [selected, setSelected] = useState<Summary | null>(null)
  const [sheet, setSheet] = useState<AccountSheet | null>(null)
  const [preview, setPreview] = useState<ExportSheet | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [confirming, setConfirming] = useState(false)
  const [notice, setNotice] = useState('')
  const opener = useRef<HTMLButtonElement>(null)
  const back = useRef<HTMLButtonElement>(null)
  const remove = useRef<HTMLButtonElement>(null)
  const before = cursors.at(-1)

  function reload(message: string) {
    setNotice(message)
    setConfirming(false)
    setPreview(null)
    setSelected(null)
    setSheet(null)
    setFailed(false)
    setCursors([])
    setPage(null)
  }

  // A remote removal also invalidates a preview or confirmation already open.
  const deleted = selected && historyRemoved(items, selected.code)
  const stale = !selected && page?.items.some(item => historyRemoved(items, item.code))
  useLayoutEffect(() => {
    if (deleted || stale) reload('其他设备已删除选注，列表已更新。')
  }, [deleted, stale])

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    async function read() {
      if (selected) {
        const result = await getSheet(selected.code, csrf, signal)
        if (signal.aborted) return
        if (result.closed && !result.picks.length) return reload('本期已无' + profileLabel + '选注，列表已更新。')
        if (!result.closed || result.code !== selected.code || result.draw_date !== selected.draw_date ||
          result.picks.length !== selected.count) return setFailed(true)
        setSheet(result)
      } else if (!page) {
        const result = await getHistory(csrf, before, signal)
        if (!signal.aborted) setPage(result)
      }
    }
    read().catch(() => { if (!signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [csrf, before, page, selected, attempt])

  useLayoutEffect(() => {
    if (selected && !confirming) back.current?.focus()
    else opener.current?.focus()
  }, [selected, preview])

  function turn(next?: string) {
    setNotice('')
    setFailed(false)
    setPage(null)
    setCursors(next ? [...cursors, next] : cursors.slice(0, -1))
  }

  if (confirming && sheet) return <DeleteHistory sheet={sheet} csrf={csrf} sync={sync}
    cancel={() => { setConfirming(false); window.requestAnimationFrame(() => remove.current?.focus()) }}
    reload={reload} />
  if (preview) return <Dialog title="图片预览" className="export-dialog" close={close}>
    <SheetPreview sheet={preview} back={() => setPreview(null)} />
  </Dialog>
  const title = selected ? '第 ' + selected.code + ' 期 · ' + historyTitle : historyTitle
  return <Dialog title={title} className="past-dialog account-history" close={close}>
    <div className="dialog-list" hidden={!!selected} key={before}>
      {notice && <p className="history-note" role="status">{notice}</p>}
      {page && (page.items.length ? <>
        <p className="history-note"><LockKeyhole size={14} />仅显示已截止的{profileLabel}号码单</p>
        {page.items.map(item => <button type="button" className="history-issue"
          data-testid="account-history-issue" key={item.code} data-code={item.code}
          onClick={e => { opener.current = e.currentTarget; setNotice(''); setSelected(item) }}>
          <span><strong>第 {item.code} 期</strong><time dateTime={item.draw_date}>开奖日 {item.draw_date}</time></span>
          <span>{item.count} 注</span>
          <span>{stateLabel(drawFor(item, history))}</span>
          <ChevronRight size={16} />
        </button>)}
      </> : <div className="history-feedback" data-testid="account-history-empty" role="status">
        <Tickets size={28} />
        <strong>暂无往期号码单</strong>
        <p>{personal ? '本期截止后，个人号码单会显示在这里。停止服务后清空。' : '本期截止后，已保存到账号的号码会显示在这里。'}</p>
      </div>)}
      {(before || page?.next_before) && <div className="history-pages">
        <button type="button" disabled={!before} onClick={() => turn()}><ChevronLeft size={15} />上一页</button>
        第 {cursors.length + 1} 页
        <button type="button" disabled={!page?.next_before} onClick={() => turn(page?.next_before ?? undefined)}>
          下一页<ChevronRight size={15} />
        </button>
      </div>}
    </div>
    {selected && <div className="dialog-list">
      <div className="history-actions">
        <button type="button" ref={back} className="history-back"
          onClick={() => { setSelected(null); setSheet(null); setFailed(false) }}>
          <ArrowLeft size={15} />返回列表
        </button>
        {sheet && <button type="button" ref={remove} className="history-remove" onClick={() => setConfirming(true)}>
          <Trash2 size={14} />删除本期选注
        </button>}
      </div>
      {sheet && <HistorySheet sheet={sheet} draw={drawFor(sheet, history)} demo={demo} preview={setPreview} />}
    </div>}
    {failed ? <div className="history-feedback" role="alert">
      <p>{personal ? '无法读取个人记录，请检查本机服务。' : '无法读取账号记录，请检查网络和登录状态。'}</p>
      <button type="button" className="secondary" onClick={() => { setFailed(false); setAttempt(n => n + 1) }}>
        <RefreshCw size={15} />重新读取
      </button>
    </div> : !(selected ? sheet : page) && <div className="history-feedback" role="status">正在读取{profileLabel}记录…</div>}
  </Dialog>
}

export function AccountHistory(props: Props) {
  const [open, setOpen] = useState(false)
  return <>
    <button type="button" className="account-history-open" data-testid="account-history"
      aria-haspopup="dialog" onClick={() => setOpen(true)}><History size={15} />{historyTitle}</button>
    {open && createPortal(<HistoryDialog key={props.csrf} {...props} close={() => setOpen(false)} />, document.body)}
  </>
}
