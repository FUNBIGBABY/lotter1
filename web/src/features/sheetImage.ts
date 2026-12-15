import { digits } from '../domain/chart'
import type { ExportPage } from '../domain/exportSheet'
import type { Ticket } from '../domain/tickets'

const width = 1080
const rowHeight = 152
const padding = 24
const radius = 58

function ball(ctx: CanvasRenderingContext2D, x: number, y: number, n: number, blue = false) {
  const fill = ctx.createLinearGradient(0, y - radius, 0, y + radius)
  fill.addColorStop(0, blue ? '#347eef' : '#f64938')
  fill.addColorStop(1, blue ? '#1d57c7' : '#d82a27')
  ctx.fillStyle = fill
  ctx.beginPath()
  ctx.arc(x, y, radius, 0, 2 * Math.PI)
  ctx.fill()
  ctx.fillStyle = '#ffffff'
  ctx.fillText(digits(n), x, y + 3)
}

// Some browsers defer the asynchronous encoder indefinitely after a download.
// Only pay for a synchronous copy if the callback misses its deadline. Encode
// this already-painted page so a later reveal or edit cannot change the image.
function encodePng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      try {
        const url = canvas.toDataURL('image/png')
        const prefix = 'data:image/png;base64,'
        if (!url.startsWith(prefix) || url.length === prefix.length) throw new Error('无法生成 PNG 图片')
        const binary = atob(url.slice(prefix.length))
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
        resolve(new Blob([bytes], { type: 'image/png' }))
      } catch (error) {
        reject(error)
      }
    }, 1500)
    try {
      canvas.toBlob(blob => {
        window.clearTimeout(timeout)
        if (blob?.size && blob.type === 'image/png') resolve(blob)
        else reject(new Error('无法生成 PNG 图片'))
      }, 'image/png')
    } catch (error) {
      window.clearTimeout(timeout)
      reject(error)
    }
  })
}

// Draw from numbers alone on a fresh canvas. Neither the page DOM nor
// issue, account, source, hit or pagination data belong in a saved image.
export async function renderNumbers(picks: readonly Ticket[]): Promise<Blob> {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = padding * 2 + rowHeight * picks.length
  try {
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('无法创建画布')
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, width, canvas.height)
    ctx.font = '700 60px Arial, sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    picks.forEach(({ reds, blue }, index) => {
      const y = padding + rowHeight * (index + 0.5)
      reds.forEach((red, i) => ball(ctx, 105 + 140 * i, y, red))
      ball(ctx, 975, y, blue, true)
    })
    return await encodePng(canvas)
  } finally {
    canvas.width = canvas.height = 0
  }
}

export function renderSheet({ picks }: Pick<ExportPage, 'picks'>) {
  return renderNumbers(picks)
}
