import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft, ChevronLeft, ChevronRight, Download, Eye, FileArchive, ImageDown, RefreshCw, Share2, X, ZoomIn, ZoomOut,
} from 'lucide-react'
import type { Draw } from '../domain/draw'
import { digits } from '../domain/chart'
import { exportPage, exportSheet, pageSize, type ExportPage, type ExportSheet } from '../domain/exportSheet'
import type { Sheet } from '../domain/tickets'
import { renderSheet } from './sheetImage'
import { packSheets } from './sheetArchive'

export const previewMedia = '(pointer: coarse), (max-width: 710px)'
const renderError = '图片生成失败，请重试。号码单已保留。'

// Keep the download URL alive briefly even if the preview is closed right away.
export function download(blob: Blob, filename: string) {
  const link = document.createElement('a')
  if (!('download' in link)) throw new Error('浏览器不支持直接下载')
  const url = URL.createObjectURL(blob)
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
  next: Pick<Draw, 'code' | 'date'>
  demo: boolean
  disabled: boolean
  preview: (sheet: ExportSheet) => void
}

export function ExportButtons({ sheet, next, demo, disabled, preview }: ButtonProps) {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const multiple = sheet.picks.length > pageSize
  const pending = useRef<AbortController | null>(null)

  useEffect(() => () => pending.current?.abort(), [])
  useEffect(() => { setMessage('') }, [sheet.picks])
  useEffect(() => {
    if (!message) return
    const timer = window.setTimeout(() => setMessage(''), 4000)
    return () => window.clearTimeout(timer)
  }, [message])

  async function save(showPreview: boolean) {
    let copy: ExportSheet
    try {
      copy = exportSheet(sheet, next, demo)
    } catch (error) {
      return setMessage(error instanceof Error ? error.message : renderError)
    }
    setMessage('')
    if (showPreview || multiple || window.matchMedia(previewMedia).matches) return preview(copy)
    const job = new AbortController()
    pending.current = job
    setBusy(true)
    try {
      const page = exportPage(copy, 1)
      const png = await renderSheet(page)
      if (job.signal.aborted) return
      try {
        download(png, page.filename)
      } catch {
        preview(copy)
      }
    } catch {
      if (!job.signal.aborted) setMessage(renderError)
    } finally {
      pending.current = null
      if (!job.signal.aborted) setBusy(false)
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

type PanelProps<T> = {
  page: T
  render: (page: T) => Promise<Blob>
  recent?: Map<string, Blob>
  enlarged: boolean
  label: string
  alt: string
  guide: string
  error: string
  multiple?: boolean
}

export function ImagePanel<T extends { filename: string }>({
  page, render, enlarged, label, alt, guide, error, multiple, recent,
}: PanelProps<T>) {
  const [image, setImage] = useState<ImageData | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [failed, setFailed] = useState(false)
  const [sharing, setSharing] = useState(false)
  const [notice, setNotice] = useState('')
  const viewport = useRef<HTMLDivElement>(null)
  const position = useRef(0)

  // Keep the same part of a long page in view when switching zoom levels.
  useLayoutEffect(() => {
    const box = viewport.current
    if (box) box.scrollTop = position.current * (box.scrollHeight - box.clientHeight)
  }, [enlarged])

  useEffect(() => {
    let active = true
    let url = ''
    async function generate() {
      try {
        const cached = attempt === 0 ? recent?.get(page.filename) : undefined
        const blob = cached ?? await render(page)
        if (!active) return
        if (recent) {
          recent.delete(page.filename)
          recent.set(page.filename, blob)
          if (recent.size > 2) recent.delete(recent.keys().next().value!)
        }
        url = URL.createObjectURL(blob)
        setImage({ blob, url, files: shareable(blob, page.filename) })
      } catch {
        if (active) setFailed(true)
      }
    }
    // A download can delay the next frame. Skip discarded mounts without
    // making a return to the previous page wait for another paint.
    queueMicrotask(() => { if (active) void generate() })
    return () => {
      active = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [page, render, attempt])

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
      setNotice(error && typeof error === 'object' && 'name' in error && error.name === 'AbortError'
        ? '已取消分享，图片仍可下载。' : '分享失败，请尝试下载或长按图片。')
    } finally {
      setSharing(false)
    }
  }

  if (failed) return <div className="export-placeholder">
    <p role="alert">{error}</p>
    <button className="secondary" onClick={() => { setImage(null); setFailed(false); setAttempt(attempt + 1) }}>
      <RefreshCw size={16} />重新生成
    </button>
  </div>
  if (!image) return <div role="status" className="export-placeholder">正在生成图片…</div>

  return <>
    <div className="export-viewport" tabIndex={0} role="region" aria-label={label} data-enlarged={enlarged}
      ref={viewport} onScroll={({ currentTarget: box }) => {
        const distance = box.scrollHeight - box.clientHeight
        position.current = distance > 0 ? box.scrollTop / distance : 0
      }}>
      <img data-testid="export-preview" src={image.url} alt={alt} onError={() => setFailed(true)} />
    </div>
    <div className="export-footer">
      <p aria-live="polite">
        {notice || (enlarged ? '已放大，可滑动查看完整图片。' : <>
          <span className="touch-guide">{image.files ? '可长按图片，或在系统分享中选择保存位置。' : '可尝试长按图片保存，或下载到文件。'}</span>
          <span className="desktop-guide">{guide}</span>
        </>)}
      </p>
      <div>
        {image.files && <button type="button" className="secondary" disabled={sharing} onClick={share}>
          <Share2 size={17} />{multiple ? '分享当前图片' : '系统分享'}
        </button>}
        <button type="button" className="primary" onClick={save}>
          <Download size={17} />{multiple ? '下载当前图片' : '下载图片'}
        </button>
      </div>
    </div>
  </>
}

function AllPages({ sheet, page }: { sheet: ExportSheet; page: ExportPage }) {
  const job = useRef<AbortController | null>(null)
  const [progress, setProgress] = useState(0)
  const [notice, setNotice] = useState('')
  useEffect(() => () => job.current?.abort(), [sheet])
  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(''), 5000)
    return () => window.clearTimeout(timer)
  }, [notice])

  async function downloadAll() {
    if (job.current) {
      job.current.abort()
      setNotice('已取消打包')
      setProgress(0)
      job.current = null
      return
    }
    const controller = new AbortController()
    job.current = controller
    setNotice('')
    try {
      const archive = await packSheets(sheet, controller.signal, setProgress)
      if (controller.signal.aborted) return
      download(archive, '拾彩-双色球-' + sheet.code + '-共' + page.pages + '张.zip')
      setNotice('已请求下载全部 ' + page.pages + ' 张图片')
    } catch {
      if (!controller.signal.aborted) setNotice('打包下载失败，可逐张保存')
    } finally {
      if (job.current === controller) {
        setProgress(0)
        job.current = null
      }
    }
  }

  const first = page.offset + 1
  const last = page.offset + page.picks.length
  return <div className="export-batch">
    <span role="status">{progress ? '打包中 ' + progress + ' / ' + page.pages + ' 张' :
      notice || <>第 {first === last ? first : first + '–' + last} 注 · 共 {page.total} 注</>}</span>
    <button type="button" onClick={downloadAll}>
      {progress ? <><X size={15} />取消打包</> : <><FileArchive size={15} />下载全部 ZIP</>}
    </button>
  </div>
}

export function SheetPreview({ sheet, back, backLabel = '返回号码单' }: {
  sheet: ExportSheet; back: () => void; backLabel?: string
}) {
  const [number, setNumber] = useState(1)
  const [enlarged, setEnlarged] = useState(false)
  const page = useMemo(() => exportPage(sheet, number), [sheet, number])
  // Only compressed PNGs from this exact sheet, scoped to the open dialog.
  const recent = useMemo(() => sheet.picks.length > pageSize ? new Map<string, Blob>() : undefined, [sheet])
  const zoomLabel = enlarged ? '适应宽度' : '放大图片'
  return <>
    <div className="export-controls">
      <button type="button" onClick={back}><ArrowLeft size={15} />{backLabel}</button>
      {page.pages > 1 ? <div>
        <button type="button" aria-label="上一张" disabled={number === 1}
          onClick={() => setNumber(number - 1)}><ChevronLeft size={18} /></button>
        <span aria-live="polite">第 {number} / {page.pages} 张</span>
        <button type="button" aria-label="下一张" disabled={number === page.pages}
          onClick={() => setNumber(number + 1)}><ChevronRight size={18} /></button>
      </div> : <span>第 {page.code} 期 · 共 {page.total} 注</span>}
      <button type="button" className="export-zoom" aria-label={zoomLabel} title={zoomLabel}
        onClick={() => setEnlarged(!enlarged)}>
        {enlarged ? <ZoomOut size={18} /> : <ZoomIn size={18} />}
      </button>
    </div>
    <ImagePanel key={number} page={page} render={renderSheet} enlarged={enlarged} recent={recent}
      label="号码单图片" alt={description(page)} guide="高清 PNG · 仅包含已确认的号码"
      error={renderError} multiple={page.pages > 1} />
    {page.pages > 1 && <AllPages sheet={sheet} page={page} />}
  </>
}
