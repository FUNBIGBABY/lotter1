import { accountEnabled, live, personal } from '../trialModes'
import { useRef, useState, type ReactNode } from 'react'
import {
  ArrowDown, ArrowUpRight, ChevronRight, CopyCheck, FlaskConical, PencilLine, Plus, Star, Tickets, Trash2, Undo2,
} from 'lucide-react'
import { digits } from '../domain/chart'
import type { Draw } from '../domain/draw'
import type { ExportSheet } from '../domain/exportSheet'
import { maxName, type Book, type Entry, type Favorite } from '../domain/book'
import { originLabels } from '../domain/picker'
import { parseSample, ticketIndex, toTicket, type Ticket } from '../domain/tickets'
import type { BookControls } from './useBook'
import { BookStatus } from './BookStatus'
import { Dialog } from './PreviewDialog'
import { Numbers } from './Numbers'
import { ExportButtons, SheetPreview } from './SheetExport'
import { TicketCheck } from './TicketCheck'

export type FavoriteForm =
  | { page: 'favorite'; entry?: Ticket; from: 'tickets' | 'favorites' }
  | { page: 'editFavorite'; entry: Favorite }
type FormView = { page: 'edit'; entry: Entry; version?: number } | FavoriteForm
export type BookView = { page: 'tickets' | 'favorites' | 'check' }
  | { page: 'export'; sheet: ExportSheet } | FormView
type Props = {
  next: Draw
  demo: boolean
  controls: BookControls
  show: (view: BookView) => void
  review: (item: Entry | Favorite) => void
}
const canSimulate = !live && import.meta.env.MODE !== 'guest'
const titles = {
  tickets: '本期号码单', favorites: '常用号码', edit: '编辑选注', favorite: '收藏号码',
  editFavorite: '编辑常用号码', check: canSimulate ? '模拟核对' : '', export: '图片预览',
}
const format = (ticket: Ticket) => ticket.reds.map(digits).join(' ') + ' + ' + digits(ticket.blue)

function UndoRemoval({ controls, favorites = false }: { controls: BookControls; favorites?: boolean }) {
  if (controls.removal?.scope !== (favorites ? 'favorites' : 'sheet')) return null
  return <div className="undo-removal">
    {favorites ? '已删除一组常用号码' : '已移除一注号码'}
    <button disabled={controls.blocked || controls.warning || (!favorites && controls.readonly)} onClick={controls.undoRemoval}>
      <Undo2 size={15} />撤销删除
    </button>
  </div>
}

function TicketRows({ controls, review, show, dialog = false, duplicate = -1 }: Props & { dialog?: boolean; duplicate?: number }) {
  const { book, blocked, warning, remove } = controls
  const favorites = new Set(book.favorites.map(format))
  return <>
    <UndoRemoval controls={controls} />
    {book.picks.map((entry, i) => {
      const label = '第' + (i + 1) + '注'
      const starred = favorites.has(format(entry))
      return <div key={entry.id} className="book-row" data-testid={dialog ? 'ticket-entry' : 'saved-ticket'}
        id={dialog ? undefined : 'entry-' + i} tabIndex={dialog ? undefined : -1} data-duplicate={duplicate === i}>
        <div className="book-meta">
          <strong>第 {digits(i + 1)} 注</strong><span>{originLabels[entry.origin]}</span>
        </div>
        <Numbers pick={entry} />
        <div className="row-tools">
          <button title="放到图上试选" aria-label={'试选' + label} disabled={blocked || controls.locked} onClick={() => review(entry)}>
            <ArrowUpRight /><span>试选</span>
          </button>
          <button title="修改这注号码" aria-label={'编辑' + label} disabled={blocked || warning || controls.readonly || controls.remote?.unavailable}
            onClick={() => show({ page: 'edit', entry, version: controls.remote && book.version })}><PencilLine /><span>编辑</span></button>
          <button title={starred ? '已收藏，可另存一份' : '收藏为常用号码'} aria-label={'收藏' + label}
            disabled={blocked || warning} onClick={() => show({ page: 'favorite', entry, from: 'tickets' })}>
            <Star className={starred ? 'starred' : undefined} /><span>{starred ? '已收藏' : '收藏'}</span>
          </button>
          <button title="从本期号码单移除" aria-label={'移除' + label} disabled={blocked || warning || controls.readonly || controls.remote?.unavailable}
            onClick={() => remove(entry.id, 'sheet')}><Trash2 /><span>移除</span></button>
        </div>
      </div>
    })}
  </>
}

function BookLinks({ controls, show, next, demo }: Props) {
  return <div className="book-links">
    <button onClick={() => show({ page: 'favorites' })}><Star size={16} />常用号码</button>
    {canSimulate && !!controls.book.picks.length && <button className="check-open" onClick={() => show({ page: 'check' })}>
      <FlaskConical size={15} />模拟核对
    </button>}
    <ExportButtons sheet={controls.book} next={next} demo={demo} disabled={controls.blocked || !!controls.remote?.unavailable}
      preview={sheet => show({ page: 'export', sheet })} />
  </div>
}

export function BookShelf(props: Props) {
  const { controls } = props
  const { book, warning, issueError } = controls
  const duplicate = ticketIndex(book, book.code, controls.history.present.pick)
  function locate() {
    const entry = document.getElementById('entry-' + duplicate)
    entry?.focus({ preventScroll: true })
    entry?.scrollIntoView({ block: 'center', inline: 'nearest' })
  }
  return <section className="surface book-shelf" aria-label="已确认号码">
    {duplicate >= 0 && <div className="duplicate-hint" data-testid="duplicate-hint" aria-live="polite">
      <CopyCheck size={16} /><span>与本期第 {digits(duplicate + 1)} 注重复，请调整号码</span>
      <button type="button" onClick={locate}>查看原注<ArrowDown size={14} /></button>
    </div>}
    {issueError && <p className="book-warning" role="alert">{issueError}</p>}
    {warning && <BookStatus controls={controls} />}
    {controls.remote?.notice}
    <div className="book-head">
      <h2><Tickets size={19} />{controls.remote?.title ?? '本期号码单'}<span>{book.picks.length} 注</span></h2>
      {!warning && <BookStatus controls={controls} />}
      <BookLinks {...props} />
    </div>
    <div className="sheet-info"><strong>第 {book.code} 期</strong><span>{props.next.date} 开奖</span>
      {controls.readonly && <strong>只读 · 仍可导出</strong>}
      <span>{controls.remote?.info ?? '仅保存在本浏览器，清除网站数据后无法找回'}</span>
    </div>
    <TicketRows {...props} duplicate={duplicate} />
    {!book.picks.length && !controls.remote?.unavailable && controls.removal?.scope !== 'sheet' && <p className="shelf-empty">选满 6 个红球和 1 个蓝球，点击「{controls.remote?.confirmLabel ?? '加入号码单'}」即可保存到这里。</p>}
  </section>
}

type FavoriteProps = {
  favorites: readonly Favorite[]
  current: Ticket | null
  blocked: boolean
  warning: boolean
  trial?: boolean
  synced?: boolean
  show: (form: FavoriteForm) => void
  review: (item: Favorite) => void
  remove: (id: string) => void
  children?: ReactNode
}

export function Favorites({ favorites, current, show, review, remove, blocked, warning, trial, synced, children }: FavoriteProps) {
  return <>
    <div className="book-head">
      <p>共 {favorites.length} 组 · 使用后填入{trial ? '临时试选' : '草稿'}</p>
      <button className="check-open" disabled={blocked || warning}
        onClick={() => show({ page: 'favorite', from: 'favorites', entry: current ?? undefined })}>
        <Plus size={15} />{current ? '收藏当前选号' : '新增常用号码'}
      </button>
    </div>
    {children}
    {favorites.map((favorite, i) => {
      const label = '收藏第' + (i + 1) + '组'
      return <div className="book-row favorite-row" key={favorite.id} data-testid="favorite-entry">
        <strong>{favorite.name}</strong>
        <Numbers pick={favorite} />
        <div className="row-tools">
          <button className="use-favorite" aria-label={'使用' + label} disabled={blocked}
            onClick={() => review(favorite)}>使用<ChevronRight size={15} /></button>
          <button title="编辑收藏" aria-label={'编辑' + label} disabled={blocked || warning}
            onClick={() => show({ page: 'editFavorite', entry: favorite })}><PencilLine /></button>
          <button title="删除收藏" aria-label={'删除' + label} disabled={blocked || warning}
            onClick={() => remove(favorite.id)}><Trash2 /></button>
        </div>
      </div>
    })}
    {!favorites.length && <p className="library-empty">还没有常用号码。可以直接新增，也可以收藏选满的一组号码。</p>}
    <p className="library-note">{accountEnabled && synced
      ? personal ? '常用号码保存在个人数据库。使用时复制到草稿，不会改动原收藏。'
        : '常用号码随账号同步。使用时复制到草稿，不会改动原收藏。'
      : '常用号码可跨期使用，仅保存在当前浏览器。清除网站数据后无法找回。'}</p>
  </>
}

type EditorProps = {
  form: FormView
  book?: Book
  blocked: boolean
  warning: boolean
  back: () => void
  save: (ticket: Ticket, name: string) => Promise<string>
  done: () => void
}

export function EditForm({ form, book, blocked, warning, back, save, done }: EditorProps) {
  const element = useRef<HTMLFormElement>(null)
  const [value, setValue] = useState(() => form.entry ? format(form.entry) : '')
  const [name, setName] = useState(() => form.page === 'editFavorite' ? form.entry.name : '')
  const [error, setError] = useState('')
  const ticket = parseSample(value)
  const editingTicket = form.page === 'edit'
  const duplicate = book && editingTicket && ticket ? ticketIndex(book, book.code, ticket) : -1
  const isNew = form.page === 'favorite'

  async function submit() {
    if (blocked || warning) return
    if (!ticket) return setError('请输入 6 个不同的红球（01–33）和 1 个蓝球（01–16）')
    const message = await save(ticket, name)
    // The dialog may have been dismissed during the issue check.
    if (!element.current) return
    if (message) return setError(message)
    done()
  }

  return <form ref={element} className="edit-form" onSubmit={e => { e.preventDefault(); void submit() }}>
    {!editingTicket && <label>收藏名称
      <input value={name} readOnly={blocked} placeholder="例如 周末常用" autoComplete="off" maxLength={maxName}
        onChange={e => { setName(e.target.value); setError('') }} />
    </label>}
    {(!isNew || !form.entry) && <>
      <label>组合号码
        <input type="text" value={value} readOnly={blocked} autoComplete="off" maxLength={60}
          placeholder="01 05 08 15 23 30 + 08"
          onChange={e => { setValue(e.target.value); setError('') }} />
      </label>
      <p>前六个为红球，最后一个为蓝球，用空格分隔。</p>
    </>}
    {ticket && <div className="edit-preview"><Numbers pick={ticket} /></div>}
    <p>{editingTicket ? '仅修改这一注，当前草稿和常用号码保持不变。' : '常用号码单独保存，修改收藏不会改变已确认的号码。'}</p>
    {error ? <p role="alert">{error}</p> : book && editingTicket && duplicate >= 0 && book.picks[duplicate].id !== form.entry.id &&
      <p role="alert">与本期第 {digits(duplicate + 1)} 注重复，请调整号码</p>}
    <div className="form-actions">
      <button type="button" className="secondary" disabled={blocked} onClick={back}>取消</button>
      <button type="submit" className="primary" disabled={blocked || warning}>{isNew ? '保存收藏' : '保存修改'}</button>
    </div>
  </form>
}

export function BookDialog({ view: requested, close, ...props }: Props & { view: BookView; close: () => void }) {
  const { controls, show } = props
  const { book, warning } = controls
  // A conflict reload or a confirmed retry invalidates the old editor. Never
  // submit its stale fields using the newest version of somebody else's edit.
  const view: BookView = (requested.page === 'edit' && requested.version !== undefined && requested.version !== book.version)
    || (requested.page === 'export' && controls.remote && !book.picks.length)
    ? { page: 'tickets' } : requested
  const back = () => show({ page: 'tickets' })
  function save(form: FormView, ticket: Ticket, name: string) {
    if (form.page === 'edit') {
      const origin = format(ticket) === format(form.entry) ? form.entry.origin
        : form.entry.origin === 'manual' ? 'manual' : 'mixed'
      return controls.edit({ ...ticket, origin, id: form.entry.id })
    }
    if (form.page === 'editFavorite' && controls.remote) {
      const current = book.favorites.find(f => f.id === form.entry.id)
      if (!current || current.name !== form.entry.name || format(current) !== format(form.entry)) {
        return Promise.resolve('其他设备已修改这组常用号码。请先复制输入内容，返回列表核对后再编辑。')
      }
    }
    return controls.favorite(name, ticket, form.page === 'editFavorite' ? form.entry.id : undefined)
  }
  if (view.page === 'export') return <Dialog className="export-dialog" title={titles.export} close={close}>
    <SheetPreview sheet={view.sheet} back={back} />
  </Dialog>
  return <Dialog className="book-dialog" title={view.page === 'tickets' && controls.remote ? controls.remote.title : titles[view.page]} close={close}>
    {canSimulate && view.page === 'check' ? <TicketCheck sheet={book} next={props.next} back={back} /> :
      <div className="dialog-list" key={view.page}>
        {warning && <BookStatus controls={controls} inDialog />}
        {controls.remote?.syncNotice}
        {(view.page === 'tickets' || view.page === 'edit') && controls.remote?.notice}
        {controls.readonly && (view.page === 'tickets' || view.page === 'edit') &&
          <div className="book-warning" role="alert">第 {book.code} 期已截止或待核实，号码单只读，仍可导出。</div>}
        {controls.issueError && (view.page === 'tickets' || view.page === 'edit') &&
          <div className="book-warning" role="alert">{controls.issueError}</div>}
        {view.page === 'tickets' && <>
          <div className="book-head">
            <p>第 {book.code} 期 · 共 {book.picks.length} 注</p>
            <BookLinks {...props} />
          </div>
          <TicketRows {...props} dialog />
          {!book.picks.length && <div className="empty-list">
            <strong>还没有加入号码</strong>
            <button type="button" className="primary" onClick={close}>去选号</button>
          </div>}
        </>}
        {view.page === 'favorites' && <>
          <button className="book-back" onClick={back}>返回号码单</button>
          <Favorites favorites={book.favorites} current={toTicket(controls.history.present.pick)} show={show} synced={!!controls.remote}
            review={props.review} blocked={controls.blocked} warning={warning}
            remove={id => controls.remove(id, 'favorites')}>
            <UndoRemoval controls={controls} favorites />
          </Favorites>
        </>}
        {(view.page === 'favorite' || view.page === 'edit' || view.page === 'editFavorite') &&
          <EditForm book={book} form={view} blocked={controls.blocked} warning={warning || (view.page === 'edit' && (controls.readonly || !!controls.remote?.unavailable))}
            save={(ticket, name) => save(view, ticket, name)}
            done={() => show({ page: view.page === 'edit' ? 'tickets' : 'favorites' })}
            back={() => show({ page: view.page === 'favorite' ? view.from : view.page === 'edit' ? 'tickets' : 'favorites' })} />}
      </div>}
  </Dialog>
}
