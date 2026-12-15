import { Zip, ZipPassThrough } from 'fflate'
import { exportPage, pageSize, type ExportSheet } from '../domain/exportSheet'
import { renderSheet } from './sheetImage'

// PNGs are already compressed. Add them sequentially and let the browser keep
// the finished parts as blobs rather than retaining every page's pixel buffer.
export async function packSheets(sheet: ExportSheet, signal: AbortSignal, progress: (page: number) => void) {
  const total = Math.ceil(sheet.picks.length / pageSize)
  const parts: Blob[] = []
  const zip = new Zip((error, bytes) => {
    if (error) throw error
    parts.push(new Blob([bytes.slice()]))
  })
  for (let number = 1; number <= total; number++) {
    signal.throwIfAborted()
    progress(number)
    const page = exportPage(sheet, number)
    const png = await renderSheet(page)
    signal.throwIfAborted()
    const data = new Uint8Array(await png.arrayBuffer())
    signal.throwIfAborted()
    const entry = new ZipPassThrough(page.filename)
    // Avoid embedding the time the user saved the sheet in each ZIP entry.
    entry.mtime = new Date(1980, 0, 1)
    zip.add(entry)
    entry.push(data, true)
  }
  zip.end()
  return new Blob(parts, { type: 'application/zip' })
}
