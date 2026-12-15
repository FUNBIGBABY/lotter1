import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Eye, ImageDown, ZoomIn, ZoomOut } from 'lucide-react'
import { Dialog } from './PreviewDialog'
import { download, ImagePanel, previewMedia } from './SheetExport'
import { renderReplay, replayDescription, replayImage, type ReplayImageInput } from './replayImage'

type Page = ReturnType<typeof replayImage>
const renderError = '回放图片生成失败，请重试。'

function ReplayPreview({ page, close }: { page: Page; close: () => void }) {
  const [enlarged, setEnlarged] = useState(false)
  const zoomLabel = enlarged ? '适应宽度' : '放大图片'
  const rows = page.answer && page.trial ? '上排开奖，下排试选' : page.answer ? '开奖号码' : '我的试选'
  return <Dialog title="回放图片" className="export-dialog" close={close}>
    <div className="export-controls">
      <span>第 {page.code} 期 · {rows}</span>
      <button type="button" className="export-zoom" aria-label={zoomLabel} title={zoomLabel}
        onClick={() => setEnlarged(!enlarged)}>
        {enlarged ? <ZoomOut size={18} /> : <ZoomIn size={18} />}
      </button>
    </div>
    <ImagePanel page={page} render={renderReplay} enlarged={enlarged}
      label="回放图片" alt={replayDescription(page)} guide="高清 PNG · 图片仅含号码" error={renderError} />
  </Dialog>
}

export function ReplayExport({ disabled, ...input }: ReplayImageInput & { disabled?: boolean }) {
  const [preview, setPreview] = useState<Page | null>(null)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const job = useRef<AbortController | null>(null)
  const empty = !input.ticket && !input.result
  const blocked = disabled || busy || empty

  useEffect(() => () => job.current?.abort(), [])
  useEffect(() => {
    if (!message) return
    const timer = window.setTimeout(() => setMessage(''), 4000)
    return () => window.clearTimeout(timer)
  }, [message])

  async function save(showPreview: boolean) {
    if (blocked || job.current) return
    let page: Page
    try {
      page = replayImage(input)
    } catch (error) {
      return setMessage(error instanceof Error ? error.message : renderError)
    }
    setMessage('')
    if (showPreview || window.matchMedia(previewMedia).matches) return setPreview(page)
    const pending = new AbortController()
    job.current = pending
    setBusy(true)
    try {
      const blob = await renderReplay(page)
      if (pending.signal.aborted) return
      try {
        download(blob, page.filename)
      } catch {
        setPreview(page)
      }
    } catch {
      if (!pending.signal.aborted) setMessage(renderError)
    } finally {
      job.current = null
      if (!pending.signal.aborted) setBusy(false)
    }
  }

  return <div className="export-actions">
    <button type="button" className="save-image" disabled={blocked} aria-busy={busy}
      title={empty ? '请先试选完整一注或揭晓结果' : undefined}
      onClick={() => save(false)}><ImageDown size={16} />保存回放图片</button>
    <button type="button" className="preview-image" title="预览回放图片" aria-label="预览回放图片"
      disabled={blocked} onClick={() => save(true)}><Eye size={16} /></button>
    {message && <span className="export-hint" role="alert">{message}</span>}
    {preview && createPortal(<ReplayPreview page={preview} close={() => setPreview(null)} />, document.body)}
  </div>
}
