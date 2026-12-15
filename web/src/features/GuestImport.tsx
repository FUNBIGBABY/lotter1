import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Cloud, Database, FileInput, HardDrive, NotebookPen, Star, Tickets } from 'lucide-react'
import { personal, profileLabel } from '../trialModes'
import { AccountError } from '../data/accountRequest'
import {
  chooseRecords, compareRecords, countRecords, draftCopies, type Choices, type Comparison,
} from '../data/guestImport'
import type { Batch, ConfirmedImport } from '../data/importSession'
import { ImportReceipt } from './ImportReceipt'
import { readGuestRecords, type GuestRecords } from '../data/guestRecords'
import { getSheet } from '../data/sheetApi'
import { slot, type SyncReplica } from '../data/syncReplica'
import { createHistory, originLabels, type Draft } from '../domain/picker'
import { Dialog } from './PreviewDialog'
import { describe } from './SyncNotice'
import './guestImport.css'

type Props = {
  issue?: string
  guard: (issue: string) => void
  sync: SyncReplica
  close: () => void
}
type Preview = { local: GuestRecords; plan: Comparison; issue?: string; cursor: number }
const emptyChoices = { selection: false, favorites: false, analyses: false }
const changed = personal ? '记录或期次已有变化，请重新预览后选择。' : '本机记录、账号或期次已有变化。请重新预览后选择。'
const Destination = personal ? Database : Cloud

function DraftText({ value }: { value: Draft }) {
  return <span>{originLabels[value.origin]} · {describe(value, '')}</span>
}

export function ImportedDrafts({ sync, issue, guard, close }: Props) {
  const snapshot = useSyncExternalStore(sync.subscribe, sync.getSnapshot)
  const [checked, setChecked] = useState(false)
  useEffect(() => {
    let active = true
    // Another tab may have changed the session while this page was hidden.
    void sync.refresh().then(() => { if (active) setChecked(true) })
    return () => { active = false }
  }, [sync])
  const copies = checked && snapshot.status !== 'offline' ? draftCopies(snapshot.items) : []
  const [error, setError] = useState('')
  function copy(from: string, value: Draft) {
    if (!issue || sync.getSnapshot() !== snapshot) return
    const current = snapshot.items.get(slot('draft', issue))
    if (current?.value && !window.confirm('替换第 ' + issue + ' 期' + profileLabel + '草稿？导入的副本会保留。')) return
    try { guard(issue) } catch { return setError('期次已变化，请先核实期次。') }
    sync.set('draft', issue, from === issue ? value : createHistory(value.pick, value.origin).present)
    close()
  }
  return <Dialog title="导入的草稿" className="import-dialog" close={close}>
    <div className="import-body">
      {snapshot.status === 'offline' ? <p role="alert">{personal ? '无法读取草稿，请检查本机服务。' : '暂时无法同步，请联网后再试。'}</p>
        : !checked || snapshot.loading ? <p role="status">正在读取{profileLabel}草稿…</p>
        : !copies.length ? <p>还没有另存的副本。导入时选择「两份都保留」，即可在这里找到{personal ? '副本' : '本机版'}。</p>
        : <p>这里只列出另存的副本。复制后副本仍在，跨期只带入号码。确认加入{profileLabel}号码单后才算正式选注。</p>}
      {error && <p role="alert">{error}</p>}
      {copies.map(item => <section key={item.id} data-testid="imported-draft" className="import-copy">
        <strong>第 {item.issue} 期</strong>
        <DraftText value={item.value} />
        <button className="secondary" disabled={!issue || snapshot.status !== 'ready' ||
          (issue !== item.issue && !item.value.pick.blue && !item.value.pick.reds.length)}
          onClick={() => copy(item.issue, item.value)}>复制到本期{profileLabel}草稿</button>
      </section>)}
    </div>
  </Dialog>
}

function PreviewOptions({ preview: { plan, local, issue }, choices, onChange, fromFile }: {
  preview: Preview; choices: Choices; onChange: (next: Choices) => void; fromFile: boolean
}) {
  const source = fromFile ? '文件' : '本机'
  const Source = fromFile ? FileInput : HardDrive
  const { picks, draft, conflict, favorites, analyses, markCount, closed, repeated } = plan
  const skippedAnalyses = local.analyses.length - analyses.length - plan.deletedAnalyses
  const skippedFavorites = local.favorites.length - favorites.length
  const categories = [
    { key: 'selection', name: '选号记录', icon: Tickets, summary: local.picks.length + ' 注 · ' + local.drafts.length + ' 份草稿',
      available: !!(picks.length || draft) && picks.length <= 500,
      note: [picks.length > 500 ? '超过单次 500 注上限，暂留本机' :
        (picks.length || draft) && '第 ' + issue + ' 期可导入 ' + [picks.length && picks.length + ' 注', draft && '1 份草稿'].filter(Boolean).join('、'),
      closed && closed + (personal ? ' 项已截止、非本期或期次待核实，不补录' : ' 项已截止或期次待核实，留在本机'),
      repeated && repeated + (personal ? ' 项已在个人记录中，自动跳过' : ' 项账号已有，自动跳过')] },
    { key: 'favorites', name: '常用号码', icon: Star, summary: local.favorites.length + ' 组',
      available: !!favorites.length && favorites.length <= 500,
      note: [favorites.length > 500 && '超过单次 500 组上限，暂留本机', skippedFavorites && skippedFavorites + ' 组同名同号，自动跳过'] },
    { key: 'analyses', name: '走势图标记', icon: NotebookPen, summary: local.analyses.length + ' 期 · ' +
      local.analyses.reduce((n, item) => n + item.value.marks.length, 0) + ' 个标记',
      available: !!analyses.length && analyses.length <= 100 && markCount <= 1000,
      note: [(analyses.length > 100 || markCount > 1000) && '超过单次 100 期或 1000 个标记上限，暂留本机',
        plan.deletedAnalyses && plan.deletedAnalyses + ' 期分析已随' + profileLabel + '选注删除，' + source + '标记不再导入',
        skippedAnalyses && skippedAnalyses + (personal ? ' 期已有个人分析，保留原图' : ' 期账号已有分析，保留账号原图')] },
  ] as const
  return <>
    {categories.map(({ key, name, icon: Icon, summary, available, note }) =>
      <label className="import-category" key={key}>
        <input type="checkbox" aria-label={name} disabled={!available} checked={choices[key]}
          onChange={e => onChange({ ...choices, [key]: e.target.checked, ...(key === 'selection' && { draft: undefined }) })} />
        <span><span className="import-label"><Icon size={16} />{name}<b>{summary}</b></span>
          {note.some(Boolean) && <small>{note.filter(Boolean).join('。')}</small>}
        </span>
      </label>)}
    {draft && conflict && <fieldset className="import-conflict">
      <legend>第 {issue} 期有两份不同的草稿</legend>
      <div data-testid="guest-draft"><strong><Source size={14} />{source}</strong><DraftText value={draft.value} /></div>
      <div data-testid="primary-draft"><strong><Destination size={14} />{profileLabel}</strong><DraftText value={conflict} /></div>
      {choices.selection ? <>
        {([['copy', '两份都保留', profileLabel + '草稿不变，' + source + '版另存为副本'],
          ['keep', '保留' + profileLabel + '草稿', personal ? source + '草稿不导入' : '本机草稿不上传'],
          ['replace', '使用' + source + '草稿', '将替换当前' + profileLabel + '草稿']] as const).map(([mode, label, note]) =>
          <label key={mode}>
            <input type="radio" name="draft" aria-label={label} checked={choices.draft === mode}
              onChange={() => onChange({ ...choices, draft: mode })} />
            <span>{label}<small>{note}</small></span>
          </label>)}
      </> : <p>勾选「选号记录」后，可选择保留方式。</p>}
    </fieldset>}
  </>
}

export function GuestImport({ automatic, importOnly, email, csrf, sync, issue, guard, close, file, resume, onDiscard }: Props & {
  automatic: boolean; importOnly: boolean; email?: string; csrf: string
  file?: { name: string; records: GuestRecords }; resume?: boolean; onDiscard?: () => void
}) {
  const snapshot = useSyncExternalStore(sync.subscribe, sync.getSnapshot)
  const [attempt, setAttempt] = useState(0)
  const [preview, setPreview] = useState<Preview>()
  const [choices, setChoices] = useState<Choices>(emptyChoices)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [pending, setPending] = useState<Batch>()
  const [receipt, setReceipt] = useState<ConfirmedImport>()
  const sending = useRef<AbortController | null>(null)
  useLayoutEffect(() => () => sending.current?.abort(), [])
  const dismiss = useEffectEvent(close)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    async function load() {
      const previous = await sync.imports.restore()
      if (signal.aborted) return
      if (previous) return setPending(previous)
      const local = file?.records ?? await readGuestRecords()
      if (signal.aborted) return
      if (!countRecords(local) && automatic) return dismiss()
      if (automatic && !attempt) await sync.flush()
      else await sync.refresh()
      signal.throwIfAborted()
      const { items, cursor, status, pending } = sync.getSnapshot()
      if (importOnly && pending) throw new AccountError('账号有待同步的修改，请在恢复写入并完成同步后重新预览。')
      if (cursor === undefined || status !== 'ready' || personal && sync.pendingSheet) {
        throw new AccountError(personal ? '请先核对个人号码单并完成同步，再重新预览。' : '请先联网并完成账号同步，再重新预览。')
      }
      // Only the public current issue can require a sheet read. No local
      // identifiers, numbers, counts or older issue codes leave the browser.
      const row = issue && items.get(slot('sheet', issue))
      const sheet = row ? await getSheet(row.key, csrf, signal) : null
      if (row && row.version !== sheet?.version) throw new AccountError(changed)
      if (!signal.aborted) setPreview({ local, issue, cursor,
        plan: compareRecords(local, items, sheet?.closed ? undefined : issue, sheet?.picks ?? []) })
    }
    load().catch(reason => {
      if (!signal.aborted) setError(reason instanceof AccountError ? reason.message : '无法完整读取本机记录，请检查浏览器存储。')
    })
    return () => controller.abort()
  }, [attempt, sync, csrf, automatic, importOnly, file])

  const selected = preview && chooseRecords(preview.plan, choices)
  const count = selected ? countRecords(selected) : 0
  const missing = !!(choices.selection && preview?.plan.conflict && !choices.draft)
  const stale = preview && (snapshot.cursor !== preview.cursor || snapshot.status !== 'ready' || issue !== preview.issue)
  const warning = error || (stale && !busy && !pending ? changed : '')
  const keepOnly = !count && choices.selection && choices.draft === 'keep'

  function restart() {
    if (pending && !window.confirm(personal ? '放弃重试并重新选择来源？已写入的记录不会撤销，原件会保留。'
      : '放弃重试并重新预览？已写入账号的记录不会撤销，本机原件会保留。')) return
    if (pending) sync.imports.clear()
    if ((pending || resume) && onDiscard) return onDiscard()
    setPending(undefined)
    setError('')
    setChoices(emptyChoices)
    setPreview(undefined)
    setAttempt(n => n + 1)
  }

  async function confirm(signal: AbortSignal) {
    if (!preview?.local.sourceId || !selected) throw new AccountError(changed)
    const latest = file?.records ?? await readGuestRecords()
    signal.throwIfAborted()
    const now = sync.getSnapshot()
    if (now.cursor !== preview.cursor || now.status !== 'ready' || personal && sync.pendingSheet ||
        JSON.stringify(latest) !== JSON.stringify(preview.local)) throw new AccountError(changed)
    if (issue && (selected.picks.length || selected.drafts.length)) {
      try { guard(issue) } catch { throw new AccountError(changed) }
    }
    return sync.imports.confirm(preview.local.sourceId, preview.cursor, selected, signal)
  }

  async function submit() {
    if (sending.current || (!pending && (warning || missing))) return
    if (!pending && !count) return close()
    const controller = new AbortController()
    sending.current = controller
    const { signal } = controller
    setBusy(true)
    setError('')
    try {
      // A lost response may itself have advanced the account cursor or
      // crossed the cutoff. Only the server can tell if it was accepted.
      const receipt = await (pending ? sync.imports.retry(signal) : confirm(signal))
      if (signal.aborted) return
      setReceipt(receipt)
      void sync.refresh()
    } catch (reason) {
      if (signal.aborted) return
      setPending(sync.imports.pending)
      setError(reason instanceof AccountError ? reason.message : '本机记录读取失败，请重新预览。')
    } finally {
      if (!signal.aborted) setBusy(false)
      sending.current = null
    }
  }

  if (automatic && !preview && !error && !pending && !receipt) return null
  const title = file ? '导入迁移文件' : resume ? '继续上次导入' : '导入本机记录'
  return <Dialog title={title} className="import-dialog" close={close} busy={busy}>
    <div className="import-body" key={receipt ? 'receipt' : pending ? 'pending' : 'preview'}>
      <div className="import-destination"><Destination size={17} />导入到 <strong>{personal ? '本机个人数据库' : email}</strong></div>
      {receipt ? <ImportReceipt {...receipt} importOnly={importOnly} /> : pending ? <>
        <p role="alert">{busy ? '正在核对上次导入…' : error || '上次导入未收到完整回执。'}</p>
        <p>重试只发送上次确认的内容。已处理的记录不会重复写入，截止后不会补录选号或草稿。</p>
        <p className="import-footnote">{sync.imports.volatile ? '重试信息仅在此页面可用，请勿刷新。' :
          personal ? '可在此标签页的「数据迁移」中继续。关闭标签页将清除重试信息。' :
            '可在此标签页的「我的账号」中继续。退出登录或关闭标签页将清除重试信息。'}</p>
        <button className="import-reset" disabled={busy} onClick={restart}>放弃重试，重新预览</button>
        <ImportReceipt input={pending} />
      </> : !preview ? !error && <p role="status">{personal ? '正在核对个人记录…' : '正在核对本机与账号记录…'}</p>
        : !countRecords(preview.local) ? <p>{file ? '迁移文件中没有可导入的记录。' : '当前浏览器还没有可导入的本机记录。'}</p>
        : <>
          {personal ? <p className="migration-preview">
            {file ? <>文件「<bdi>{file.name}</bdi>」</> : '当前浏览器的本机记录'}共 {countRecords(preview.local)} 项。仅导入勾选内容，原件会保留。
          </p> : <p>仅上传勾选的记录，原件仍留在本机。</p>}
          <fieldset disabled={busy || !!warning}>
            <PreviewOptions preview={preview} choices={choices} onChange={setChoices} fromFile={!!file} />
          </fieldset>
          {personal && selected && count > 0 && <details className="migration-selection">
            <summary>核对待导入的 {count} 项记录</summary>
            <ImportReceipt input={selected} preview />
          </details>}
          <p className="import-footnote">{personal ? '选号与草稿仅写入当前可编辑期，其他期不会补录。'
            : '清除浏览器数据可能丢失本机记录。导入不含历史回放，也不会开启 AI 长期记忆。'}</p>
        </>}
    </div>
    <div className="import-footer">
      {receipt ? <button className="primary" onClick={close}>完成</button> : pending ? <>
        <button className="secondary" disabled={busy} onClick={close}>稍后处理</button>
        <button className="primary" disabled={busy} onClick={() => void submit()}>{busy ? '正在重试…' : '重试原导入'}</button>
      </> : <>
        {warning && <p role="alert">{warning}</p>}
        <button className="secondary" disabled={busy} onClick={close}>暂不导入</button>
        {warning ? <button className="primary" onClick={restart}>重新预览</button> :
          <button className="primary" disabled={busy || missing || (!count && !keepOnly)} onClick={() => void submit()}>
            {busy ? '正在导入…' : keepOnly ? '保留' + profileLabel + '草稿' : '确认导入'}
          </button>}
      </>}
    </div>
  </Dialog>
}
