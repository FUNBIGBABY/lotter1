import { expect, type Page } from '@playwright/test'

// Check the encoded file, including archive entries and fallback downloads.
// Read chunk boundaries so text-like bytes in compressed pixels do not match.
export function expectNumberPng(png: Buffer, rows: number) {
  expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
  expect(png.readUInt32BE(16)).toBe(1080)
  expect(png.readUInt32BE(20)).toBe(48 + 152 * rows)
  const chunks: string[] = []
  let offset = 8
  while (offset < png.length) {
    const type = png.toString('ascii', offset + 4, offset + 8)
    chunks.push(type)
    offset += 12 + png.readUInt32BE(offset)
    if (type === 'IEND') break
  }
  expect(offset).toBe(png.length)
  expect(chunks[0]).toBe('IHDR')
  expect(chunks).toContain('IDAT')
  expect(chunks.at(-1)).toBe('IEND')
  expect(chunks.filter(type => ['tEXt', 'iTXt', 'zTXt', 'eXIf'].includes(type))).toEqual([])
}

// Record the complete text sequence while drawing and encoding the real PNG.
export function observeImage(page: Page) {
  return page.evaluateHandle(() => {
    const labels: string[] = []
    const fill = CanvasRenderingContext2D.prototype.fillText
    CanvasRenderingContext2D.prototype.fillText = function (...args) {
      if (this.canvas.width === 1080) labels.push(args[0])
      fill.apply(this, args)
    }
    return labels
  })
}
