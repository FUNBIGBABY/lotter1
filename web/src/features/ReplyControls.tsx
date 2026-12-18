import { useState } from 'react'
import { createPortal } from 'react-dom'
import { ImageDown } from 'lucide-react'
import { describe } from '../domain/assistantCommands'
import { imageFilename } from '../domain/exportSheet'
import type { Ticket } from '../domain/tickets'
import { Dialog } from './PreviewDialog'
import { ImagePanel } from './SheetExport'
import { renderSheet } from './sheetImage'

type Page = { filename: string; picks: Ticket[] }

export function ReplyControls({ picks, compact, toggle, inspect }: {
  picks: Ticket[]; compact: boolean; toggle: () => void; inspect: boolean
}) {
  const [page, setPage] = useState<Page>()
  return <div className="reply-controls">
    {inspect && <span>点球看走势</span>}
    <button type="button" aria-expanded={!compact} onClick={toggle}>{compact ? '查看详情' : '仅看号码'}</button>
    <button type="button" aria-haspopup="dialog" onClick={() => setPage({ filename: imageFilename, picks })}>
      <ImageDown size={15} aria-hidden />存号码图
    </button>
    {page && createPortal(<Dialog title="号码图片" className="export-dialog" close={() => setPage(undefined)}>
      <ImagePanel page={page} render={renderSheet} enlarged={false} label="号码图片"
        alt={page.picks.map(describe).join('。')} guide="高清 PNG · 图片仅含号码" error="图片生成失败，请重试。" />
    </Dialog>, document.body)}
  </div>
}
