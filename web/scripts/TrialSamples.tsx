// The offline trial has its own entry, sharing a single React bundle with the chart.
import '../src/main'
import { useState } from 'react'
import { createPortal } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { previewNext } from '../src/data/preview'
import { exportSheet, type ExportSheet } from '../src/domain/exportSheet'
import { Dialog } from '../src/features/PreviewDialog'
import { SheetPreview } from '../src/features/SheetExport'

function TrialSamples() {
  const [preview, setPreview] = useState<ExportSheet | null>(null)
  const [message, setMessage] = useState('')
  function open(count: number) {
    // Do not open, seed or replace the visitor's book. Neither unconfirmed
    // selection below should appear in the PNGs, including the last page.
    const sample = {
      code: previewNext.code,
      picks: Array.from({ length: count }, (_, i) => ({
        reds: [1, 5, 8, 15, 23, 30 + Math.floor(i / 16)], blue: i % 16 + 1,
      })),
      draft: { pick: { reds: [2, 7, 33], blue: null } },
      candidates: [{ reds: [3, 9, 17, 19, 27, 33], blue: 12, origin: 'ai' }],
    }
    setMessage('')
    try {
      setPreview(exportSheet(sample, previewNext, true))
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '示例生成失败，请重试。')
    }
  }

  const close = () => setPreview(null)
  return <>
    <div className="trial-examples">
      {[0, 1, 5, 31].map(count => <button key={count} type="button" className="secondary"
        data-count={count} onClick={() => open(count)}>
        {count ? '预览 ' + count + ' 注' : '试空单'}
      </button>)}
    </div>
    <p role="status">{message}</p>
    {preview && createPortal(<Dialog title="试用号码单" className="export-dialog" close={close}>
      <SheetPreview sheet={preview} back={close} backLabel="返回示例" />
    </Dialog>, document.body)}
  </>
}

createRoot(document.getElementById('trial-samples')!).render(<TrialSamples />)
