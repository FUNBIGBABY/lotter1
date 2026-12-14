import { digits } from '../domain/chart'
import type { ExportPage } from '../domain/exportSheet'

type Context = CanvasRenderingContext2D
const width = 1080
const rowHeight = 144
const firstRow = 314
const font = 'Arial, "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'

export function text(ctx: Context, value: string, x: number, y: number, size: number, weight: number,
  color: string, align: CanvasTextAlign = 'left', maxWidth?: number) {
  ctx.font = weight + ' ' + size + 'px ' + font
  ctx.fillStyle = color
  ctx.textAlign = align
  ctx.textBaseline = 'middle'
  ctx.fillText(value, x, y, maxWidth)
}

function gradient(ctx: Context, top: number, bottom: number, from: string, to: string) {
  const paint = ctx.createLinearGradient(0, top, 0, bottom)
  paint.addColorStop(0, from)
  paint.addColorStop(1, to)
  return paint
}

function circle(ctx: Context, x: number, y: number, radius: number, color: string | CanvasGradient) {
  ctx.fillStyle = color
  ctx.beginPath()
  ctx.arc(x, y, radius, 0, 2 * Math.PI)
  ctx.fill()
}

export function rounded(ctx: Context, x: number, y: number, w: number, h: number, r: number, color: string) {
  ctx.fillStyle = color
  ctx.beginPath()
  if (typeof ctx.roundRect === 'function') ctx.roundRect(x, y, w, h, r)
  else ctx.rect(x, y, w, h)
  ctx.fill()
}

// Keep the illustration in the header, clear of all seven columns.
export function landscape(ctx: Context) {
  const sky = ctx.createLinearGradient(420, 0, width, 210)
  sky.addColorStop(0, '#fff5e8')
  sky.addColorStop(1, '#ffddbc')
  ctx.fillStyle = sky
  ctx.fillRect(0, 0, width, 310)
  circle(ctx, 882, 162, 121, '#fff2cf70')
  circle(ctx, 882, 162, 98, '#fff6cf99')
  circle(ctx, 882, 162, 83, gradient(ctx, 79, 245, '#ff8843', '#ffce57'))

  const ridges = [
    ['#ffc39b', 'M560 286 Q666 254 698 225 T788 201 Q848 234 937 181 T1080 130'],
    ['#ffab72', 'M482 310 Q540 304 641 247 T834 243 Q929 271 1080 168'],
    ['#f28050', 'M655 305 Q780 287 877 231 T1048 214 L1080 201'],
    ['#ed5c36', 'M826 307 Q919 283 1008 244 Q1041 229 1080 225'],
  ]
  for (const [color, line] of ridges) {
    ctx.fillStyle = color
    ctx.fill(new Path2D(line + ' L1080 310 Z'))
  }
  ctx.lineCap = 'round'
  ctx.lineWidth = 2
  ctx.strokeStyle = '#fff1bdb0'
  for (let i = 0; i < 6; i++) {
    ctx.save()
    ctx.translate(0, i * 9)
    ctx.stroke(new Path2D('M646 300 C780 300 832 269 910 228 S1029 188 1080 184'))
    ctx.restore()
  }
  rounded(ctx, 735, 151, 111, 8, 4, '#fff2d8')
  rounded(ctx, 701, 167, 93, 5, 3, '#fff7e3')
  rounded(ctx, 930, 116, 98, 6, 3, '#ffefce')
  ctx.strokeStyle = '#b15530'
  ctx.lineWidth = 4
  ctx.stroke(new Path2D('M660 101 Q673 101 682 110 Q686 95 701 90 M724 74 Q732 74 738 80 Q741 70 751 67'))
}

function header(ctx: Context, sheet: ExportPage, logo: HTMLImageElement | null) {
  landscape(ctx)
  if (logo) ctx.drawImage(logo, 66, 48, 62, 62)
  text(ctx, '拾彩', logo ? 140 : 66, 82, 50, 700, '#39241b')
  rounded(ctx, 268, 61, 3, 38, 1, '#e6c9af')
  text(ctx, '双色球号码单', 297, 83, 36, 600, '#714334')
  if (import.meta.env.MODE !== 'guest' && sheet.demo) {
    rounded(ctx, 532, 55, 100, 51, 25, '#ffe2c9')
    text(ctx, '演示', 582, 82, 28, 600, '#a74a20', 'center')
  }
  text(ctx, '第 ' + sheet.code + ' 期', 66, 171, 69, 700, '#34231c', 'left', 600)
  text(ctx, '开奖日期 ' + sheet.date, 70, 243, 32, 500, '#705244')
  rounded(ctx, 405, 228, 3, 28, 1, '#dfc5ad')
  text(ctx, '共 ' + sheet.total + ' 注', 435, 243, 32, 600, '#a84221', 'left', 166)
}

export function ball(ctx: Context, x: number, y: number, n: number, blue = false) {
  const fill = blue ? gradient(ctx, y - 49, y + 49, '#478ff7', '#276ae0')
    : gradient(ctx, y - 49, y + 49, '#ff6351', '#eb372f')
  circle(ctx, x, y, 49, fill)
  text(ctx, digits(n), x, y + 3, 50, 700, '#ffffff', 'center')
}

function draw(ctx: Context, page: ExportPage, logo: HTMLImageElement | null) {
  const bottom = firstRow + page.picks.length * rowHeight
  ctx.fillStyle = '#fff0e0'
  ctx.fillRect(0, 0, width, ctx.canvas.height)
  header(ctx, page, logo)
  rounded(ctx, 32, 298, width - 64, bottom - 298 + 10, 34, '#fffefd')
  page.picks.forEach((pick, index) => {
    const top = firstRow + rowHeight * index
    const y = top + rowHeight / 2
    if (index > 0) {
      ctx.fillStyle = '#f1e9e0'
      ctx.fillRect(72, top - 1, 936, 2)
    }
    text(ctx, digits(page.offset + index + 1), 108, y + 2, 36, 600, '#92796b', 'center', 91)
    pick.reds.forEach((red, i) => ball(ctx, 207 + i * 116, y, red))
    rounded(ctx, 858, y - 3, 34, 6, 3, '#bfaaa0')
    rounded(ctx, 872, y - 17, 6, 34, 3, '#bfaaa0')
    ball(ctx, 959, y, pick.blue, true)
  })
  const footer = bottom + 69
  text(ctx, '个人选号记录，非彩票凭证', 64, footer, 32, 500, '#835d4b')
  if (page.pages > 1) {
    text(ctx, '第 ' + page.page + ' / ' + page.pages + ' 张', 1010, footer, 32, 600, '#835d4b', 'right')
  } else {
    text(ctx, '理性购彩', 1010, footer, 32, 500, '#835d4b', 'right')
  }
}

// Reuse the page's logo if loaded. A decorative asset should never hold up
// local export during an outage, including on older browsers without decode().
function loadedLogo() {
  const image = document.querySelector<HTMLImageElement>('.brand img')
  if (!image?.complete || !image.naturalWidth) return null
  return image.src.startsWith('data:image/') || new URL(image.src).origin === location.origin ? image : null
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

// Fixed physical pixels keep the saved file independent of zoom and screen size.
// Render one page at a time, releasing the backing store even if encoding fails.
export async function renderPng(height: number, paint: (ctx: Context, logo: HTMLImageElement | null) => void): Promise<Blob> {
  const logo = loadedLogo()
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  try {
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('无法创建画布')
    paint(ctx, logo)
    return await encodePng(canvas)
  } finally {
    canvas.width = canvas.height = 0
  }
}

export function renderSheet(page: ExportPage) {
  return renderPng(firstRow + page.picks.length * rowHeight + 124, (ctx, logo) => draw(ctx, page, logo))
}
