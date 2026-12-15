import { accountEnabled, personal } from '../trialModes'
import { AlertCircle, HardDrive, Check, LoaderCircle } from 'lucide-react'
import { digits } from '../domain/chart'
import type { Book } from '../domain/book'
import type { BookControls } from './useBook'

const labels = {
  loading: '读取本机记录中',
  ready: '自动保存至本机',
  saving: '正在保存',
  saved: '已保存至本机',
  failed: '本页更改未保存，请检查存储权限或剩余空间。',
  conflict: '其他页面已更新记录，本页更改未保存。',
}

function describe(draft: Book['draft']) {
  if (!draft) return '空白草稿'
  const { pick, locked, excluded } = draft
  function list(reds: readonly number[], blues: readonly number[]) {
    return [reds.length && '红 ' + reds.map(digits).join(' '), blues.length && '蓝 ' + blues.map(digits).join(' ')]
      .filter(Boolean).join(' / ')
  }
  const fixed = list(locked.reds, locked.blue ? [locked.blue] : [])
  const skipped = list(excluded.reds, excluded.blues)
  return [list(pick.reds, pick.blue ? [pick.blue] : []), fixed && '锁定' + fixed, skipped && '排除' + skipped]
    .filter(Boolean).join(' · ')
}

export function BookStatus({ controls, inDialog = false }: { controls: BookControls; inDialog?: boolean }) {
  const { status, warning, other, book, blocked, retry, resolve, dirty } = controls
  if (!warning) {
    if (accountEnabled && controls.remote && (status === 'saved' || status === 'ready')) {
      return <span data-testid="book-status" className="book-status"><Check size={14} />{controls.remote.saving
        ? '正在保存' : controls.remote.unavailable ? '等待核实' : personal
          ? book.draft || book.picks.length ? '已保存至个人数据库' : '已连接个人数据库'
          : book.draft ? '草稿已保存至账号'
          : book.picks.length ? '已保存至账号' : '已连接'}</span>
    }
    const Icon = status === 'saved' ? Check : status === 'saving' ? LoaderCircle : HardDrive
    return <span data-testid="book-status" className="book-status"><Icon size={14} />{labels[status]}</span>
  }
  return <div data-testid={inDialog ? undefined : 'book-status'} className="book-warning" role="alert">
    <div><AlertCircle size={16} />{other && book.sourceId && other.sourceId !== book.sourceId
      ? '本机存储已重建，本页更改未保存。' : labels[status]}</div>
    {inDialog && other ? <p>可先复制输入的内容，再关闭面板，在选号栏下方选择要保留的记录。</p>
      : other ? <>
        {dirty && <div className="compare-drafts">
          <p><b>本机</b>{describe(other.draft)}</p>
          <p><b>本页</b>{describe(book.draft)}</p>
        </div>}
        <p>号码单和常用号码将载入本机记录。{dirty && '选择一份草稿后，另一份会被替换。'}</p>
        <div>
          <button disabled={blocked} onClick={() => resolve(false)}>载入本机记录</button>
          {dirty && <button disabled={blocked} onClick={() => resolve(true)}>采用本页草稿</button>}
        </div>
      </> : <>
        <p>请暂时不要刷新页面。重试会检查本机记录并保存草稿，其他操作需重新确认。</p>
        <button disabled={blocked} onClick={retry}>重试保存</button>
      </>}
  </div>
}
