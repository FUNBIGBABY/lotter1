import { useEffect, useMemo, useState } from 'react'
import {
  ArrowLeft, ChevronLeft, ChevronRight, Download, Eye, ImageDown, RefreshCw, Share2,
} from 'lucide-react'
import type { Draw } from '../domain/draw'
import { digits } from '../domain/chart'
import { exportPage, exportSheet, pageSize, type ExportPage, type ExportSheet } from '../domain/exportSheet'
import type { Sheet } from '../domain/tickets'
import { renderSheet } from './sheetImage'

const previewMedia = '(pointer: coarse), (max-width: 710px)'
const renderError = '图片生成失败，请重试。号码单已保留。'

// Keep the download URL alive briefly even if the preview is closed right away.
function download(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.append(link)
  try {
    link.click()
  } finally {
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 30000)
  }
}

type ButtonProps = {
  sheet: Sheet
  next: Draw
  disabled: boolean
  preview: (sheet: ExportSheet) => void
}

export function ExportButtons({ sheet, next, disabled, preview }: ButtonProps) {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const multiple = sheet.picks.length > pageSize

  useEffect(() => { setMessage('') }, [sheet.picks])
  useEffect(() => {
    if (!message) return
    const timer = window.setTimeout(() => setMessage(''), 4000)
    return () => window.clearTimeout(timer)
  }, [message])

  async function save(showPreview: boolean) {
    let copy: ExportSheet
    try {
      copy = exportSheet(sheet, next)
    } catch (error) {
      return setMessage(error instanceof Error ? error.message : renderError)
    }
    setMessage('')
    if (showPreview || multiple || window.matchMedia(previewMedia).matches) return preview(copy)
    setBusy(true)
    try {
      const page = exportPage(copy, 1)
      download(await renderSheet(page), page.filename)
    } catch {
      setMessage(renderError)
    } finally {
      setBusy(false)
    }
  }

  return <div className="export-actions">
    <button type="button" className="save-image" disabled={busy || disabled}
      onClick={() => save(false)}><ImageDown size={16} />{busy ? '生成中…' : '保存图片'}</button>
    {!multiple && !!sheet.picks.length && <button type="button" className="preview-image" title="预览图片"
      aria-label="预览图片" disabled={busy || disabled} onClick={() => save(true)}><Eye size={16} /></button>}
    {message && <span className="export-hint" role="alert">{message}</span>}
  </div>
}

function shareable(blob: Blob, filename: string) {
  try {
    if (!navigator.share || !navigator.canShare) return null
    const files = [new File([blob], filename, { type: 'image/png' })]
    return navigator.canShare({ files }) ? files : null
  } catch {
    return null
  }
}

function description(page: ExportPage) {
  const rows = page.picks.map((pick, i) =>
    '第' + (page.offset + i + 1) + '注，红球 ' + pick.reds.map(digits).join(' ') + '，蓝球 ' + digits(pick.blue))
  return ['拾彩双色球第 ' + page.code + ' 期，开奖日期 ' + page.date + '，共 ' + page.total + ' 注', ...rows].join('。')
}

type ImageData = { blob: Blob; url: string; files: File[] | null }

function ImagePanel({ page }: { page: ExportPage }) {
  const [image, setImage] = useState<ImageData | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [failed, setFailed] = useState(false)
  const [sharing, setSharing] = useState(false)
  const [notice, setNotice] = useState('')

  useEffect(() => {
    let active = true
    let url = ''
    async function generate() {
      try {
        const blob = await renderSheet(page)
        if (!active) return
        url = URL.createObjectURL(blob)
        setImage({ blob, url, files: shareable(blob, page.filename) })
      } catch {
        if (active) setFailed(true)
      }
    }
    // Defer until mounted so a discarded preview never encodes an extra page.
    const frame = requestAnimationFrame(generate)
    return () => {
      active = false
      cancelAnimationFrame(frame)
      if (url) URL.revokeObjectURL(url)
    }
  }, [page, attempt])

  function save() {
    if (!image) return
    try {
      download(image.blob, page.filename)
      setNotice('已请求下载，请在浏览器下载列表中查找「' + page.filename + '」。')
    } catch {
      setNotice('无法下载，请尝试长按或右键保存图片。')
    }
  }

  async function share() {
    if (!image?.files || sharing) return
    setSharing(true)
    setNotice('')
    // Call the platform directly from the tap. The PNG is already encoded.
    try {
      await navigator.share({ files: image.files })
    } catch (error) {
      setNotice(error instanceof Error && error.name === 'AbortError'
        ? '已取消分享，图片仍可下载。' : '分享失败，请尝试下载或长按图片。')
    } finally {
      setSharing(false)
    }
  }

  if (failed) return <div className="export-placeholder">
    <p role="alert">{renderError}</p>
    <button className="secondary" onClick={() => { setImage(null); setFailed(false); setAttempt(attempt + 1) }}>
      <RefreshCw size={16} />重新生成
    </button>
  </div>
  if (!image) return <div role="status" className="export-placeholder">正在生成图片…</div>

  return <>
    <div className="export-viewport" tabIndex={0} role="region" aria-label="号码单图片">
      <img data-testid="export-preview" src={image.url} alt={description(page)} onError={() => setFailed(true)} />
    </div>
    <div className="export-footer">
      <p aria-live="polite">
        {notice || <>
          <span className="touch-guide">{image.files ? '可长按图片，或在系统分享中选择保存位置。' : '可尝试长按图片保存，或下载到文件。'}</span>
          <span className="desktop-guide">高清 PNG · 仅包含已确认的号码</span>
        </>}
      </p>
      <div>
        {image.files && <button type="button" className="secondary" disabled={sharing} onClick={share}>
          <Share2 size={17} />系统分享
        </button>}
        <button type="button" className="primary" onClick={save}>
          <Download size={17} />{page.pages === 1 ? '下载图片' : '下载当前图片'}
        </button>
      </div>
    </div>
  </>
}

export function SheetPreview({ sheet, back }: { sheet: ExportSheet; back: () => void }) {
  const [number, setNumber] = useState(1)
  const page = useMemo(() => exportPage(sheet, number), [sheet, number])
  return <>
    <div className="export-controls">
      <button type="button" onClick={back}><ArrowLeft size={15} />返回号码单</button>
      {page.pages > 1 ? <div>
        <button type="button" aria-label="上一张" disabled={number === 1}
          onClick={() => setNumber(number - 1)}><ChevronLeft size={18} /></button>
        <span aria-live="polite">第 {number} / {page.pages} 张</span>
        <button type="button" aria-label="下一张" disabled={number === page.pages}
          onClick={() => setNumber(number + 1)}><ChevronRight size={18} /></button>
      </div> : <span>第 {page.code} 期 · 共 {page.total} 注</span>}
    </div>
    <ImagePanel key={number} page={page} />
  </>
}
