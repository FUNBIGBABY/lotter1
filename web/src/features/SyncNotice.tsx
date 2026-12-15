import { personal, profileLabel } from '../trialModes'
import { useState } from 'react'
import { ChevronRight, NotebookPen } from 'lucide-react'
import { type Pending, type SyncReplica } from '../data/syncReplica'
import type { Change } from '../data/syncApi'
import { digits } from '../domain/chart'
import { pointLabel } from '../domain/marks'
import type { Draft } from '../domain/picker'
import { Dialog } from './PreviewDialog'

const names = { draft: '草稿', favorite: '常用号码', analysis: '分析标记' }
function balls(reds: readonly number[], blue: number | null) {
  return [reds.length && '红 ' + reds.map(digits).join(' '), blue && '蓝 ' + digits(blue)].filter(Boolean).join(' · ')
}
export function describe(value: Change['value'], target: string) {
  if (!value) return '已清空'
  if ('marks' in value) return value.marks.map(m => pointLabel(m.a, target) +
    (m.kind === 'line' ? ' → ' + pointLabel(m.b, target) : ' 圈号')).join('、')
  if ('name' in value) return value.name + ' · ' + balls(value.reds, value.blue)
  const { pick, locked, excluded } = value
  const fixed = balls(locked.reds, locked.blue)
  return [balls(pick.reds, pick.blue), fixed && '锁定 ' + fixed,
    excluded.reds.length && '排除红 ' + excluded.reds.map(digits).join(' '),
    excluded.blues.length && '排除蓝 ' + excluded.blues.map(digits).join(' ')].filter(Boolean).join(' / ')
}

export function SyncNotice({ sync }: { sync: SyncReplica }) {
  const { status, conflicts, volatile, pending } = sync.getSnapshot()
  if (status === 'offline') return <div role="alert" className="book-warning" data-testid="sync-offline">
    <p>{!pending ? '暂时无法同步。' : volatile ? '修改仅保留在本页，请勿关闭。'
      : '修改仅保存在本机当前标签页，联网后自动重试。'}</p>
    <button onClick={() => void sync.refresh()}>重试同步</button>
  </div>
  if (!conflicts.length) return null
  const { local, remote } = conflicts[0]
  const stale = local.conflict === 'VERSION_CONFLICT'
  function resolve(item: Pending, keep: boolean) {
    sync.resolve(item, keep)
  }
  return <div className="book-warning sync-conflict" role="alert" data-testid="sync-conflict">
    <strong>{local.entity !== 'favorite' && '第 ' + local.key + ' 期'}{names[local.entity]}{stale
      ? personal ? '在另一页面有更新' : '在另一台设备上有更新' : local.conflict === 'ISSUE_CLOSED' ? '已过截止时间'
      : local.conflict === 'ANALYSIS_DELETED' ? '已删除，本页改动未上传' : '未能保存'}</strong>
    <p>本页　{describe(local.value, local.key)}</p>
    <p>{profileLabel}　{describe(remote?.value ?? null, local.key)}</p>
    <div>
      <button onClick={() => resolve(local, false)}>采用{profileLabel}版本</button>
      {stale && <button onClick={() => resolve(local, true)}>保留本页版本</button>}
    </div>
  </div>
}

export function OlderDrafts({ drafts, copy, remove, blocked }: {
  drafts: { code: string; draft: Draft }[]
  copy: (draft: Draft) => void
  remove: (code: string) => void
  blocked: boolean
}) {
  const [open, setOpen] = useState(false)
  if (!drafts.length) return null
  return <div className="old-account-drafts">
    <button onClick={() => setOpen(true)} data-testid="older-drafts"><NotebookPen size={15} />
      {personal ? '还有' : '账号有'} {drafts.length} 期未确认的草稿<ChevronRight size={14} /></button>
    {open && <Dialog title={profileLabel + '往期草稿'} className="book-dialog" close={() => setOpen(false)}>
      <div className="dialog-list">
        <p>这些号码未加入正式号码单。关闭后仍保留原稿，复制只带入所选号码。</p>
        {drafts.map(({ code, draft }) => <section key={code} data-testid="account-draft">
          <strong>第 {code} 期</strong>
          <p>{describe(draft, code)}</p>
          <div>
            <button disabled={blocked || (!draft.pick.reds.length && !draft.pick.blue)}
              onClick={() => { copy(draft); setOpen(false) }}>复制到本期</button>
            <button disabled={blocked} onClick={() => {
              if (window.confirm('放弃第 ' + code + ' 期' + profileLabel + '草稿？已确认的选注不会改变。')) {
                remove(code)
                if (drafts.length === 1) setOpen(false)
              }
            }}>放弃草稿</button>
          </div>
        </section>)}
      </div>
    </Dialog>}
  </div>
}
