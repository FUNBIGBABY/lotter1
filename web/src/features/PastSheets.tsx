import { useEffect, useMemo, useState } from 'react'
import { ChevronRight, Copy, LockKeyhole, NotebookPen, RefreshCw } from 'lucide-react'
import {
  acknowledgePastDraft, BookConflictError, discardPastDraft, readPastBooks, type PastBook,
} from '../data/bookStore'
import type { ReadonlyDataset } from '../data/draws'
import type { Book } from '../domain/book'
import { digits } from '../domain/chart'
import type { Draw } from '../domain/draw'
import { createSheetChecker } from '../domain/results'
import type { ExportSheet } from '../domain/exportSheet'
import type { BookControls } from './useBook'
import { Numbers } from './Numbers'
import { Dialog } from './PreviewDialog'
import { ExportButtons, SheetPreview } from './SheetExport'
import { CheckedTicket } from './TicketCheck'
import { ResultStamp } from './ResultStamp'
import type { IssueSession } from './LiveDraws'
import './pastSheets.css'

type Props = {
  data: ReadonlyDataset
  controls?: BookControls
  session?: IssueSession
  onOpenChange: (open: boolean) => void
}
type Action = 'keep' | 'copy' | 'discard'
type Confirmation = 'replace' | 'discard'

function stateLabel(draw: Draw) {
  if (draw.resultState === 'pending') return '已截止 · 等待开奖'
  if (draw.resultState === 'review') return '已截止 · 结果核验中'
  return '已截止 · 已开奖'
}

function colors(reds: readonly number[], blues: readonly number[]) {
  return [reds.length && '红 ' + reds.map(digits).join(' '), blues.length && '蓝 ' + blues.map(digits).join(' ')]
    .filter(Boolean).join(' · ')
}

type DraftProps = {
  code: string
  draft: NonNullable<Book['draft']>
  controls?: BookControls
  adjacent: boolean
  disabled: boolean
  run: (action: Action) => void
}

function PastDraft({ code, draft, controls, adjacent, disabled, run }: DraftProps) {
  const [confirm, setConfirm] = useState<Confirmation | null>(null)
  const { pick, locked, excluded } = draft
  const fixed = colors(locked.reds, locked.blue ? [locked.blue] : [])
  const skipped = colors(excluded.reds, excluded.blues)
  const hasNumbers = !!(pick.reds.length || pick.blue)
  const current = controls?.book
  const canCopy = controls && !controls.readonly && !controls.blocked && !controls.warning &&
    controls.status !== 'saving' && !disabled && hasNumbers

  return <section className="past-draft" data-testid="past-draft" aria-label="未确认草稿">
    <h3><NotebookPen size={16} />未确认草稿<span>不计入号码单</span></h3>
    {hasNumbers && <Numbers pick={pick} />}
    {fixed && <p>锁定 {fixed}</p>}
    {skipped && <p>排除 {skipped}</p>}
    {confirm ? <>
      {confirm === 'discard' ?
        <p>确定放弃第 {code} 期草稿吗？放弃后无法恢复，已确认的号码会保留。</p> :
        <p>第 {current?.code} 期已有草稿。替换会清除当前草稿和规则，原期草稿仍会保留。</p>}
      <div className="past-actions">
        <button className="secondary" disabled={disabled} onClick={() => setConfirm(null)}>取消</button>
        {confirm === 'discard' ?
          <button className="primary" disabled={disabled} onClick={() => run('discard')}>确认放弃</button> :
          <button className="primary" disabled={!canCopy} onClick={() => run('copy')}>替换当前草稿</button>}
      </div>
    </> : <>
      {!hasNumbers ? <p>仅设置了排除规则，没有可复制的号码。</p> :
        !current || controls?.readonly ? <p>当前暂停选号。可先保留草稿，等新一期开放后再复制。</p> :
          controls?.warning ? <p>请先在选号栏下方处理保存提示，再复制草稿。</p> :
            <p>只复制号码到第 {current.code} 期，原稿和规则留在第 {code} 期。复制后需另行确认。</p>}
      <div className="past-actions">
        <button className="past-discard" disabled={disabled} onClick={() => setConfirm('discard')}>放弃草稿</button>
        <button className="secondary" disabled={disabled} onClick={() => run('keep')}>保留原草稿</button>
        {current && hasNumbers && <button className="primary" disabled={!canCopy}
          onClick={() => current.draft ? setConfirm('replace') : run('copy')}>
          <Copy size={15} />{adjacent ? '复制到下一期' : '复制到当前期'}
        </button>}
      </div>
    </>}
  </section>
}

export function PastSheets({ data, controls, session, onOpenChange }: Props) {
  const [books, setBooks] = useState<PastBook[]>([])
  const [target, setTarget] = useState<string | null>(null)
  const [preview, setPreview] = useState<ExportSheet | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [notice, setNotice] = useState('')
  const [draftFirst, setDraftFirst] = useState(false)
  const opened = target !== null
  const [check] = useState(createSheetChecker)
  const checked = useMemo(() => check(books, data.history), [check, books, data.history])

  useEffect(() => {
    if (!opened) return
    onOpenChange(true)
    return () => onOpenChange(false)
  }, [opened, onOpenChange])

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(''), 2600)
    return () => window.clearTimeout(timer)
  }, [notice])

  useEffect(() => {
    let ignore = false
    // Only the public history window can identify closed issues. Never guess a previous code.
    const codes = data.history.map(draw => draw.code).reverse()
    readPastBooks(codes).then(records => {
      if (ignore) return
      setBooks(records)
      setTarget(code => records.some(item => item.code === code) ? code : null)
      setError('')
    }).catch(() => {
      if (!ignore) setError('往期号码单读取失败，请检查本机存储。')
    }).finally(() => { if (!ignore) setBusy(false) })
    return () => { ignore = true }
  }, [data.history, attempt])

  function reload() {
    setBusy(true)
    setAttempt(n => n + 1)
  }

  function close() {
    setPreview(null)
    setTarget(null)
  }

  function open(code: string, processDraft = false) {
    setDraftFirst(processDraft)
    setPreview(null)
    setTarget(code)
    // A second tab may have handled the draft while this page was open.
    reload()
  }

  async function apply(book: Book, action: Action) {
    if (busy || error) return
    setBusy(true)
    try {
      if (action === 'copy') {
        if (!controls) return setBusy(false)
        const message = await controls.copyPastDraft(book)
        if (message) {
          setBusy(false)
          return setError(message)
        }
        setNotice('已复制到第 ' + controls.book.code + ' 期草稿')
        requestAnimationFrame(() => {
          document.querySelector('.picker[data-code="' + controls.book.code + '"]')
            ?.scrollIntoView({ block: 'center', inline: 'nearest' })
        })
      } else if (action === 'keep') {
        await acknowledgePastDraft(book)
        setNotice('草稿已保留在第 ' + book.code + ' 期')
      } else {
        await discardPastDraft(book)
        setNotice('已放弃第 ' + book.code + ' 期草稿')
      }
      close()
      reload()
    } catch (reason) {
      setError(reason instanceof BookConflictError ? '其他页面已更改记录，请重新读取后再操作。' :
        '操作未完成，请检查本机存储后再试。')
      setBusy(false)
    }
  }

  const first = books[0]
  const pending = books.find(item => item.draft && !item.acknowledged)
  const recent = first && data.history.find(draw => draw.code === first.code)
  const previousCode = data.next ? data.next.previousCode : data.history.at(-1)?.code
  const latest = recent?.code === previousCode
  const book = books.find(item => item.code === target)
  const draw = book && data.history.find(item => item.code === book.code)
  const matches = book && checked.get(book.code)?.hits
  const draft = book?.draft && <PastDraft key={book.version} code={book.code} draft={book.draft} controls={controls}
    adjacent={book.code === previousCode} disabled={busy || !!error} run={action => void apply(book, action)} />
  const showDraftFirst = !matches || draftFirst
  const update = import.meta.env.MODE !== 'guest' && session?.trial
    ? (session.trial.canUpdateResult ? session.trial : undefined)
    : session && { label: '更新结果', advance: session.refresh }
  const retry = <div className="past-error" role="alert">
    {error}<button disabled={busy} onClick={reload}>重新读取记录</button>
  </div>
  return <>
    {notice && <div className="toast" aria-live="polite">{notice}</div>}
    {error && !opened ? retry : recent && <section className="past-strip" aria-label="往期选号">
      <button onClick={() => open(first.code)} disabled={busy} data-testid="past-open">
        <LockKeyhole size={14} />{session?.identity && '本机'}{latest ? '上期号码单' : '往期号码单'}<ChevronRight size={14} />
      </button>
      <span aria-live="polite">第 {first.code} 期 · {checked.has(first.code)
        ? <>已开奖 · 已核对 {first.picks.length} 注{(recent.resultVersion ?? 0) > 1 && <b className="revised">已更正</b>}</>
        : <>{first.picks.length} 注 · {stateLabel(recent)}</>}</span>
      {pending && <div className="past-reminder" data-testid="past-reminder">
        <span>{pending.code === previousCode ? '上一期' : '第 ' + pending.code + ' 期'}选号已结束，你还有一组未确认的号码</span>
        <button disabled={busy} onClick={() => open(pending.code, true)}>处理草稿</button>
      </div>}
    </section>}
    {opened && (preview ? <Dialog title="图片预览" className="export-dialog" close={close}>
      <SheetPreview sheet={preview} back={() => setPreview(null)} />
    </Dialog> : <Dialog title="往期号码单" className="past-dialog" close={close}>
      <div className="dialog-list" data-testid="past-sheet" key={target}>
        {error && retry}
        {book && draw && <>
          <div className="past-heading">
            {books.length > 1 ? <select aria-label="查看期号" value={book.code} disabled={busy}
              onChange={e => { setDraftFirst(false); setTarget(e.target.value) }}>
              {books.map(item => {
                const version = checked.get(item.code)?.draw.resultVersion
                return <option key={item.code} value={item.code}>
                  第 {item.code} 期{version && (version > 1 ? ' · 已更正' : ' · 已核对')}
                </option>
              })}
            </select> : <strong>第 {book.code} 期</strong>}
            <span><LockKeyhole size={14} />{stateLabel(draw)}</span>
          </div>
          {session?.message && <div className="past-sync" role="alert">{session.message}</div>}
          {showDraftFirst && draft}
          {!!book.picks.length && <section className="past-outcome" aria-live="polite">
            <div className="outcome-heading">
              <strong>{matches ? (import.meta.env.MODE !== 'guest' && data.source === 'sample' ? '模拟开奖号码' : '开奖号码') :
                draw.resultState === 'review' ? '核验中，暂停核对' : '开奖后自动核对'}</strong>
              {update && <button onClick={update.advance} disabled={session?.checking || busy}>
                <RefreshCw size={14} />{update.label}</button>}
            </div>
            {matches && <div data-testid="past-result">
              <Numbers pick={draw} />
              <ResultStamp draw={draw} />
            </div>}
          </section>}
          <div className="past-summary">
            <div><strong>{matches ? '已核对' : '已确认'} {book.picks.length} 注 · 只读</strong>
              <small>开奖日 {draw.date}{matches && ' · 实心球命中'}</small></div>
            {!!book.picks.length && <ExportButtons sheet={book} next={draw} demo={data.source !== 'snapshot'}
              disabled={busy || !!error} preview={setPreview} />}
          </div>
          {book.picks.map((pick, index) => matches ?
            <CheckedTicket key={pick.id} pick={pick} index={index} hits={matches[index]} past /> :
            <div key={pick.id} className="past-ticket" data-testid="past-ticket">
              <span>第 {digits(index + 1)} 注</span><Numbers pick={pick} />
            </div>)}
          {!showDraftFirst && draft}
          {!book.picks.length && <p>这一期未确认任何号码，暂无可导出的号码单。</p>}
        </>}
      </div>
    </Dialog>)}
  </>
}
