import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { LockKeyhole, RefreshCw, Tickets } from 'lucide-react'
import { readLocalSheets, type PastBook } from './data/bookStore'
import { digits } from './domain/chart'
import { type ExportSheet, validDate } from './domain/exportSheet'
import { Numbers } from './features/Numbers'
import { Dialog } from './features/PreviewDialog'
import { ExportButtons, SheetPreview } from './features/SheetExport'
import './styles.css'
import './features/export.css'
import './readonly.css'

function LocalSheet({ book, open }: { book: PastBook; open: (copy: ExportSheet) => void }) {
  const { code, drawDate, picks, draft } = book
  const date = drawDate && validDate(drawDate) ? drawDate : null
  return <section className="local-sheet surface" data-testid="local-sheet" data-code={code}>
    <header>
      <div><h2>第 {code} 期</h2>
        <p>{date ? '开奖日 ' + date : '未记录开奖日期'} · {picks.length} 注</p></div>
      {date && !!picks.length && <ExportButtons sheet={book} next={{ code, date }} demo={false}
        disabled={false} preview={open} />}
    </header>
    {!!picks.length && !date && <p>旧记录缺少开奖日期，请在服务恢复后从对应期次导出。</p>}
    {picks.map((pick, i) => <div className="local-pick" key={pick.id} data-testid="local-ticket">
      <span>第 {digits(i + 1)} 注</span><Numbers pick={pick} />
    </div>)}
    {draft && <div className="local-draft" data-testid="local-draft">
      <p>未确认草稿 · 不计入导出图片</p>
      {draft.pick.reds.length || draft.pick.blue ? <Numbers pick={draft.pick} /> : <p>仅保存了选号规则</p>}
    </div>}
  </section>
}

function LocalRecords() {
  const [records, setRecords] = useState<Awaited<ReturnType<typeof readLocalSheets>> | null>(null)
  const [error, setError] = useState('')
  const [image, setImage] = useState<ExportSheet | null>(null)
  useEffect(() => {
    readLocalSheets().then(setRecords).catch(() => setError('无法读取本机记录。请在原浏览器中打开，检查网站存储权限。'))
  }, [])
  const close = () => setImage(null)
  return <main className="local-records">
    <header>
      <span className="brand flex items-center"><img src="/shicai.svg" alt="" />拾彩</span>
      <button className="secondary" onClick={() => location.replace('/')}><RefreshCw size={15} />重新连接</button>
    </header>
    <div className="local-intro">
      <h1><Tickets size={22} />本机号码单 <span><LockKeyhole size={13} />只读</span></h1>
      <p>这里可以查看和导出当前浏览器保存的号码。选号和开奖核对已暂停，重新连接后可返回走势图。</p>
    </div>
    {error ? <p role="alert">{error}</p> : !records ? <p role="status">正在读取本机记录…</p> : <>
      {!!records.unreadable && <p role="alert">有 {records.unreadable} 期记录不完整，已保留原数据。</p>}
      {!records.books.length && !records.unreadable && <p role="status">当前浏览器还没有保存号码单或草稿。</p>}
      {records.books.map(book => <LocalSheet key={book.code} book={book} open={setImage} />)}
    </>}
    <footer>个人选号记录，非彩票凭证</footer>
    {image && <Dialog title="图片预览" className="export-dialog" close={close}>
      <SheetPreview sheet={image} back={close} />
    </Dialog>}
  </main>
}

// Even when opened directly from Vite, never label a demo book as a real one.
document.documentElement.dataset.drawSource = 'snapshot'
createRoot(document.getElementById('root')!).render(<LocalRecords />)
