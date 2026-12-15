import { readFile } from 'node:fs/promises'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { expectNumberPng, observeImage } from './numberPng'

const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const preview = (page: Page) => page.getByTestId('export-preview')
const filename = '号码.png'

async function downloadPNG(page: Page, action: () => Promise<void>, rows = 1, name = filename) {
  const [download] = await Promise.all([page.waitForEvent('download'), action()])
  expect(download.suggestedFilename()).toBe(name)
  const png = await readFile(await download.path())
  expectNumberPng(png, rows)
  return png.readUInt32BE(20)
}

test('空单提示先确认，五注直接下载 PNG，图中仅按原顺序绘制 35 个球号', async ({ page }) => {
  await page.goto('/')
  const save = button(page, '保存图片')
  await save.click()
  await expect(page.getByText(/请先加入至少一注号码/)).toBeVisible()
  const row = page.getByTestId('pick-row')
  const saved = page.getByTestId('saved-ticket')
  for (const [index, blue] of [5, 2, 8, 1, 9].entries()) {
    await row.locator('[data-ball=blue-' + blue + ']').click()
    await button(page, '随机补齐').click()
    await button(page, '加入号码单').click()
    await expect(saved).toHaveCount(index + 1)
  }
  await row.locator('[data-ball=red-33]').click()
  const expected = await saved.locator('.ball').allTextContents()
  expect(expected).toHaveLength(35)
  const drawn = await observeImage(page)
  await downloadPNG(page, () => save.click(), 5)
  expect(await drawn.jsonValue()).toEqual(expected)
  await expect(row.locator('[aria-pressed=true] .digit')).toHaveText(['33'])
})

test('图标加载失败、缺少圆角绘制能力且直存被阻止时，可以从预览取回图片', async ({ page }) => {
  await page.route('**/shicai.svg', route => route.abort())
  await page.goto('/')
  await button(page, '随机一注').click()
  await button(page, '加入号码单').click()
  await expect(page.getByTestId('saved-ticket')).toHaveCount(1)
  await page.evaluate(() => {
    Object.defineProperty(CanvasRenderingContext2D.prototype, 'roundRect', { value: undefined })
    const click = HTMLAnchorElement.prototype.click
    HTMLAnchorElement.prototype.click = function () {
      HTMLAnchorElement.prototype.click = click
      throw new Error('direct download blocked')
    }
  })
  await button(page, '保存图片').click()
  await expect(preview(page)).toHaveJSProperty('naturalWidth', 1080)
  await expect(preview(page)).not.toHaveAttribute('alt', /拾彩/)
  await downloadPNG(page, () => button(page, '下载图片').click())
})

test('预览生成失败后可重新生成，保留原注', async ({ page }) => {
  await page.goto('/')
  await button(page, '随机一注').click()
  await button(page, '加入号码单').click()
  const saved = page.getByTestId('saved-ticket')
  await expect(saved).toHaveCount(1)
  const balls = await saved.locator('.ball').allTextContents()
  const encoder = await page.evaluateHandle(() => {
    const original = HTMLCanvasElement.prototype.toBlob
    HTMLCanvasElement.prototype.toBlob = callback => callback(null)
    return original
  })
  await button(page, '预览图片').click()
  const retry = button(page, '重新生成')
  await expect(retry).toBeVisible()
  await encoder.evaluate(original => { HTMLCanvasElement.prototype.toBlob = original })
  await retry.click()
  await expect(preview(page)).toHaveJSProperty('naturalWidth', 1080)
  // A logo or illustration might bypass fillText. Inspect the actual decoded PNG.
  const pixels = await preview(page).evaluate((image: HTMLImageElement) => {
    const canvas = document.createElement('canvas')
    canvas.width = image.naturalWidth
    canvas.height = image.naturalHeight
    const context = canvas.getContext('2d')!
    context.drawImage(image, 0, 0)
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height)
    const centers = [105, 245, 385, 525, 665, 805, 975]
    let stray = 0
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] === 255 && data[i + 1] === 255 && data[i + 2] === 255 && data[i + 3] === 255) continue
      const x = i / 4 % canvas.width + .5
      const y = Math.floor(i / 4 / canvas.width) + .5
      if (!centers.some(center => (x - center) ** 2 + (y - 100) ** 2 <= 59 ** 2)) stray++
    }
    const colors = centers.map(center => {
      const i = (100 * canvas.width + center - 45) * 4
      return data[i] > data[i + 2] ? 'red' : data[i] < data[i + 2] ? 'blue' : 'neutral'
    })
    return { stray, colors }
  })
  expect(pixels).toEqual({ stray: 0, colors: ['red', 'red', 'red', 'red', 'red', 'red', 'blue'] })
  await button(page, '关闭').click()
  await expect(saved.locator('.ball')).toHaveText(balls)
})

test('16 注分成两张，跨页序号连续，窄屏和横屏都能下载当前页', async ({ page }) => {
  test.setTimeout(90_000)
  await page.goto('/')
  for (let n = 1; n <= 16; n++) {
    await page.getByTestId('pick-row').locator('[data-ball=blue-' + n + ']').click()
    await button(page, '随机补齐').click()
    await button(page, '加入号码单').click()
    await expect(page.getByTestId('saved-ticket')).toHaveCount(n)
  }
  await button(page, '保存图片').click()
  const dialog = page.getByRole('dialog')
  const next = button(dialog, '下一张')
  const prev = button(dialog, '上一张')
  const save = button(dialog, '下载当前图片')
  await expect(prev).toBeDisabled()
  await expect(preview(page)).toHaveAttribute('alt', /第1注.*第15注/)
  await expect(preview(page)).not.toHaveAttribute('alt', /第16注/)
  await page.setViewportSize({ width: 320, height: 700 })
  await expect(save).toBeInViewport()
  const viewport = dialog.getByRole('region', { name: '号码单图片' })
  await viewport.evaluate(el => { el.scrollTop = el.scrollHeight })
  await button(dialog, '放大图片').click()
  expect(await viewport.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true)
  expect(await viewport.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(2)
  await button(dialog, '适应宽度').click()
  expect(await viewport.evaluate(el => el.scrollWidth === el.clientWidth)).toBe(true)
  expect(await viewport.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(2)

  // Hold a real encode in flight while cancelling, then fail the next batch.
  // Neither path may deliver a partial archive or break the current PNG.
  const downloads: string[] = []
  page.on('download', file => downloads.push(file.suggestedFilename()))
  const encoder = await page.evaluateHandle(() => {
    const original = HTMLCanvasElement.prototype.toBlob
    let release: () => void
    HTMLCanvasElement.prototype.toBlob = function (cb) {
      release = () => original.call(this, cb, 'image/png')
    }
    return () => {
      release()
      HTMLCanvasElement.prototype.toBlob = cb => {
        HTMLCanvasElement.prototype.toBlob = original
        cb(null)
      }
    }
  })
  await button(dialog, '下载全部 ZIP').click()
  await button(dialog, '取消打包').click()
  await encoder.evaluate(release => release())
  await expect(dialog).toContainText('已取消打包')
  await button(dialog, '下载全部 ZIP').click()
  await expect(dialog).toContainText('打包下载失败')
  await expect(preview(page)).toBeVisible()
  const tall = await downloadPNG(page, () => save.click(), 15, '号码-01.png')
  await next.click()
  await expect(next).toBeDisabled()
  await expect(preview(page)).toHaveAttribute('alt', /第16注.*蓝球 16/)
  await page.setViewportSize({ width: 844, height: 390 })
  await expect(save).toBeInViewport()
  await expect.poll(() => viewport.evaluate(el => el.clientHeight)).toBeGreaterThan(300)
  const short = await downloadPNG(page, () => save.click(), 1, '号码-02.png')
  expect(short).toBeLessThan(tall)
  // The previous PNG is already available even if encoding becomes unavailable.
  const restore = await page.evaluateHandle(() => {
    const original = HTMLCanvasElement.prototype.toBlob
    HTMLCanvasElement.prototype.toBlob = cb => cb(null)
    return () => { HTMLCanvasElement.prototype.toBlob = original }
  })
  await prev.click()
  await expect(preview(page)).toHaveJSProperty('naturalHeight', tall)
  await button(dialog, '返回号码单').click()
  await expect(dialog.getByTestId('ticket-entry')).toHaveCount(16)
  // A new preview must rebuild from its own snapshot even with the same filename.
  await button(dialog, '保存图片').click()
  await expect(button(page, '重新生成')).toBeVisible()
  await restore.evaluate(release => release())
  expect(downloads).toHaveLength(2)
})

test.describe('手机保存图片', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

  async function oneTicket(page: Page) {
    await page.goto('/')
    await button(page, '随机一注').tap()
    await button(page, '加入号码单').tap()
    await expect(page.getByTestId('saved-ticket')).toHaveCount(1)
  }

  test('系统不支持文件分享时，从号码单弹窗仍可预览及下载', async ({ page }) => {
    await page.addInitScript(() => Object.assign(navigator, { canShare: () => false, share: async () => {} }))
    await oneTicket(page)
    await page.getByRole('navigation').getByRole('button', { name: /号码单/ }).tap()
    const dialog = page.getByRole('dialog')
    await button(dialog, '保存图片').tap()
    await expect(preview(page)).toBeVisible()
    await expect(preview(page)).toHaveJSProperty('naturalWidth', 1080)
    await expect(button(dialog, '系统分享')).toBeHidden()
    await downloadPNG(page, () => button(dialog, '下载图片').tap())
  })

  test('取消分享或系统拒绝时保留预览，重试发送 PNG，不能将分享等同于保存到相册', async ({ page }) => {
    await oneTicket(page)
    const attempts = await page.evaluateHandle(() => {
      const files: string[] = []
      Object.assign(navigator, {
        canShare: (data: ShareData) => data.files?.[0]?.type === 'image/png',
        share: async (data: ShareData) => {
          const file = data.files?.[0]
          if (Object.keys(data).join() !== 'files' || data.files?.length !== 1) throw new Error('只应分享单张图片')
          if (!(file instanceof File) || !file.size || file.type !== 'image/png') throw new Error('缺少 PNG 文件')
          files.push(file.name)
          if (files.length === 1) throw new DOMException('cancel', 'AbortError')
          if (files.length === 2) throw new DOMException('denied', 'NotAllowedError')
        },
      })
      return files
    })
    await button(page, '保存图片').tap()
    const dialog = page.getByRole('dialog')
    const share = button(dialog, '系统分享')
    for (const message of ['已取消分享', '分享失败']) {
      await share.tap()
      await expect(dialog).toContainText(message)
      await expect(dialog).not.toContainText(/已保存[到至]相册|保存成功/)
      await expect(preview(page)).toBeVisible()
    }
    await share.tap()
    await expect.poll(() => attempts.jsonValue()).toEqual([filename, filename, filename])
    await expect(dialog).not.toContainText(/已保存[到至]相册|保存成功|分享失败/)
    await button(dialog, '关闭').tap()
    await expect(page.getByTestId('saved-ticket')).toHaveCount(1)
  })
})
