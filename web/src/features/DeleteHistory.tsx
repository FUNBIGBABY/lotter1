import { personal, profileLabel } from '../trialModes'
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { LockKeyhole, NotebookPen, Trash2 } from 'lucide-react'
import { deleteHistory, SheetFailure, type AccountSheet, type HistoryDeletion } from '../data/sheetApi'
import { slot, type SyncReplica } from '../data/syncReplica'
import { newId } from '../domain/book'
import { Dialog } from './PreviewDialog'

type Props = {
  sheet: AccountSheet
  csrf: string
  sync: SyncReplica
  cancel: () => void
  reload: (notice: string) => void
}

function analysisOf(items: ReturnType<SyncReplica['getSnapshot']>['items'], code: string) {
  const row = items.get(slot('analysis', code))
  return { version: row?.version ?? 0, count: row?.entity === 'analysis' ? row.value?.marks.length ?? 0 : 0 }
}

export function DeleteHistory({ sheet, csrf, sync, cancel, reload }: Props) {
  const { code, picks, version } = sheet
  const snapshot = useSyncExternalStore(sync.subscribe, sync.getSnapshot)
  const [review, setReview] = useState<ReturnType<typeof analysisOf>>()
  const [include, setInclude] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [pending, setPending] = useState<HistoryDeletion>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const sending = useRef<AbortController | null>(null)
  useLayoutEffect(() => () => sending.current?.abort(), [])

  // Pin both versions to the displayed counts. A newer analysis arriving
  // during confirmation must never inherit the user's checkbox selection.
  useEffect(() => {
    let active = true
    void sync.refresh().then(() => {
      if (!active) return
      const current = sync.getSnapshot()
      if (current.loading || current.status === 'offline') return setError('无法核对本期标记，请联网后重试。')
      if (current.pendingKeys.has(slot('analysis', code))) return setError('本期标记尚未同步，请先处理未保存的修改。')
      if (current.items.get(slot('sheet', code))?.version !== version) return setError(profileLabel + '号码单已变化，请返回列表重新打开。')
      setReview(analysisOf(current.items, code))
    })
    return () => { active = false }
  }, [code, version, sync, attempt])

  const changed = review && (analysisOf(snapshot.items, code).version !== review.version ||
    snapshot.pendingKeys.has(slot('analysis', code)))
  const warning = error || (changed && !busy && !pending ? '本期标记已变化，请重新核对数量和删除范围。' : '')
  const uncertain = () => reload('尚未确认删除结果，请核对最新' + profileLabel + '记录。')

  async function submit() {
    if (!review || sending.current || (!pending && warning)) return
    const input = pending ?? {
      request_id: newId(), base_version: version, delete_analysis: include, analysis_version: review.version,
    }
    const controller = new AbortController()
    sending.current = controller
    setBusy(true)
    setError('')
    try {
      const result = await deleteHistory(code, csrf, input, controller.signal)
      if (controller.signal.aborted) return
      reload('已删除第 ' + code + ' 期的 ' + picks.length + ' 注选注。' +
        (include ? '本期分析标记已同时删除。' : review.count ? '标记仍可在「分析记录」中查看。' : ''))
      sync.historyDeleted(code, input, result.revision)
    } catch (reason) {
      if (controller.signal.aborted) return
      if (!(reason instanceof SheetFailure) || reason.code === 'SHEET_UNAVAILABLE') {
        setPending(input)
        setError('暂时无法确认删除结果。可重试原删除，范围不会改变。')
      } else {
        setPending(undefined)
        if (reason.code === 'HISTORY_NOT_FOUND') {
          reload(reason.message)
          void sync.refresh()
        } else {
          setError(reason.code === 'VERSION_CONFLICT' ? profileLabel + '记录已变化，本次未删除。请重新核对。' : reason.message)
        }
      }
    } finally {
      sending.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  function recheck() {
    setInclude(false)
    setReview(undefined)
    setError('')
    setAttempt(n => n + 1)
  }

  return <Dialog title="删除本期选注" className="history-delete" close={pending ? uncertain : cancel} busy={busy}>
    <div className="history-delete-body">
      <div className="history-scope">
        <strong>第 {code} 期</strong>
        <span><LockKeyhole size={14} />已截止</span>
        <p>将从{profileLabel}历史中删除本期全部 <b>{picks.length} 注</b>，其他{personal ? '页面' : '设备'}同步后也会移除。删除后无法撤销或补录。</p>
      </div>
      {review ? <label className="history-option">
        <input type="checkbox" aria-label="同时删除本期分析标记" checked={include}
          disabled={busy || !!pending || !!warning || !review.count} onChange={e => setInclude(e.target.checked)} />
        <span>同时删除本期分析标记
          <small><NotebookPen size={14} />{review.count} 个标记
            {review.count > 0 && (include ? '将随选注删除' : '将保留在「分析记录」中')}</small>
        </span>
      </label> : !warning && <p role="status">正在核对本期标记…</p>}
      <p>其他期的分析、草稿、常用号码和本机记录均保留。</p>
      {warning && <p role="alert">{warning}</p>}
    </div>
    <div className="history-delete-actions">
      <button type="button" className="secondary" disabled={busy} onClick={pending ? uncertain : cancel}>
        {pending ? '返回列表' : '取消'}
      </button>
      {warning && !pending ? <button type="button" className="primary" onClick={recheck}>重新核对</button>
        : <button type="button" className="primary" disabled={!review || busy} onClick={() => void submit()}>
          <Trash2 size={16} />{busy ? '正在删除…' : pending ? '重试原删除' : '确认删除'}
        </button>}
    </div>
  </Dialog>
}
