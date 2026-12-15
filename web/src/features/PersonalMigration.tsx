import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowRight, FileInput, FolderInput, HardDrive, ListChecks, NotebookPen, RefreshCw } from 'lucide-react'
import { readMigrationFile } from '../data/migrationFile'
import type { GuestRecords } from '../data/guestRecords'
import type { AccountIdentity } from './AccountAccess'
import { GuestImport, ImportedDrafts } from './GuestImport'
import { ImportReceipt } from './ImportReceipt'
import { Dialog } from './PreviewDialog'

type Panel = 'menu' | 'local' | 'retry' | 'copies' | 'receipt' | { name: string; records: GuestRecords }

type Props = {
  anchor: HTMLElement | null
  owner: AccountIdentity
  issue?: string
  guard: (issue: string) => void
}

function MigrationMenu({ owner, show }: { owner: AccountIdentity; show: (panel: Panel | null) => void }) {
  const { imports } = owner.sync
  const [pending, setPending] = useState<boolean>()
  const [reading, setReading] = useState(false)
  const [error, setError] = useState('')
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => {
    let active = true
    void imports.restore().then(batch => { if (active) setPending(!!batch) })
    return () => { active = false }
  }, [imports])

  async function choose(file: File) {
    setReading(true)
    setError('')
    try {
      // The preview and the later confirmation use this same in-memory snapshot.
      const records = await readMigrationFile(file)
      show({ name: file.name, records })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '文件读取失败，请重新选择。')
      setReading(false)
    }
  }

  return <Dialog title="数据迁移" className="import-dialog" close={() => show(null)} busy={reading}>
    <div className="import-body migration-menu">
      <p>将选号、草稿、常用号码和标记复制到个人数据库。先预览，再确认，原记录会保留。</p>
      {pending === undefined ? <p role="status">正在核对上次导入…</p> : pending ? <>
        <p role="alert">上次导入结果待确认，请先核对。</p>
        <button type="button" className="primary" onClick={() => show('retry')}>
          <RefreshCw size={16} />继续上次导入
        </button>
      </> : <>
        <button type="button" className="migration-source" aria-label="导入本机记录"
          onClick={() => show('local')} disabled={reading}>
          <HardDrive size={20} />
          <span>导入本机记录<small>当前浏览器在此入口保存的本机号码单</small></span>
          <ArrowRight size={17} />
        </button>
        <button type="button" className="migration-source" aria-label="导入迁移文件"
          onClick={() => input.current?.click()} disabled={reading}>
          <FileInput size={20} />
          <span>导入迁移文件<small>从旧版导出的 JSON 文件，最大 4 MB</small></span>
          <ArrowRight size={17} />
        </button>
        <input hidden ref={input} type="file" aria-label="选择迁移文件" accept=".json,application/json"
          disabled={reading} onChange={event => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (file) void choose(file)
          }} />
        {reading && <p role="status">正在读取迁移文件…</p>}
        {error && <p role="alert">{error}</p>}
        <details>
          <summary>如何从旧版导出？</summary>
          <p>请保持旧服务运行。用原来的浏览器打开旧站，把地址中端口号后面的部分改成 <code>/migrate.html</code>，按提示导出，再回到这里选择文件。</p>
        </details>
      </>}
      <div className="import-links">
        <button type="button" onClick={() => show('copies')} disabled={reading}>
          <NotebookPen size={15} />导入的草稿
        </button>
        {imports.last && <button type="button" onClick={() => show('receipt')} disabled={reading}>
          <ListChecks size={15} />上次导入结果
        </button>}
      </div>
      <p className="import-footnote">只导入当前可编辑期的选号和草稿，已截止或其他期不补录。迁移不包含对话、偏好或历史回放。</p>
    </div>
  </Dialog>
}

export function PersonalMigration({ anchor, owner, issue, guard }: Props) {
  const [panel, show] = useState<Panel | null>(null)
  const close = () => show(null)
  const { sync, csrf } = owner
  return <>
    {anchor && createPortal(<button type="button" className="migration-entry" aria-haspopup="dialog"
      onClick={() => show('menu')}><FolderInput size={16} />数据迁移</button>, anchor)}
    {panel === 'menu' && <MigrationMenu owner={owner} show={show} />}
    {panel === 'copies' && <ImportedDrafts sync={sync} issue={issue} guard={guard} close={close} />}
    {panel === 'receipt' && sync.imports.last && <Dialog title="上次导入结果" className="import-dialog" close={close}>
      <div className="import-body">
        <ImportReceipt {...sync.imports.last} />
        <p className="import-footnote">本页只保留最近一次回执，刷新后清除。已导入的记录仍然保留。</p>
      </div>
      <div className="import-footer"><button className="primary" onClick={close}>完成</button></div>
    </Dialog>}
    {panel && (panel === 'local' || panel === 'retry' || typeof panel === 'object') &&
      <GuestImport sync={sync} issue={issue} guard={guard} close={close} csrf={csrf}
        automatic={false} importOnly={false} file={typeof panel === 'object' ? panel : undefined} resume={panel === 'retry'}
        onDiscard={() => show('menu')} />}
  </>
}
