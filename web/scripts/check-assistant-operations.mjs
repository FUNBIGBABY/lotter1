// Run via tests.check_assistant --operations. Only the private pipe controls the simulator.
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { chromium, expect, webkit } from '@playwright/test'
import { image } from './check-boundaries.mjs'

const [engine, origin] = process.argv.slice(2)
if (!['chrome', 'webkit'].includes(engine) || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) {
  throw new Error('Run through tests.check_assistant --operations')
}
const directory = 'test-results/assistant-operations-' + engine + '/'
await mkdir(directory, { recursive: true })
const system = existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
const browser = engine === 'webkit' ? await webkit.launch() :
  await chromium.launch({ channel: system ? 'chrome' : undefined })
const pipe = createInterface({ input: process.stdin })
const replies = pipe[Symbol.asyncIterator]()
const deadline = setTimeout(() => {
  console.error('Timed out waiting for the pause/resume exercise')
  process.exit(1)
}, 150_000)
const button = (page, name) => page.getByRole('button', { name, exact: true })
const chosen = row => row.locator('[data-ball][aria-pressed=true] .digit')
const endpoint = origin + '/api/v1/assistant/suggest'
const errors = []

async function switchAssistant(page, action) {
  process.stdout.write(action + '\n')
  expect((await replies.next()).value).toBe('ok')
  await button(page, '刷新额度').click()
  await expect(button(page, '刷新额度')).toBeEnabled()
}

async function exercise(mobile) {
  const page = await browser.newPage({
    viewport: mobile ? { width: 360, height: 800 } : { width: 1366, height: 900 },
    isMobile: mobile, hasTouch: mobile,
  })
  page.setDefaultTimeout(10000)
  page.on('pageerror', e => errors.push(e.name))
  const sent = []
  await page.route(/^https?:/, route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== origin || url.pathname.startsWith('/api/v1/me/') ||
        (request.method() !== 'GET' && request.url() !== endpoint)) {
      errors.push('unexpected request')
      return route.abort()
    }
    if (request.url() === endpoint) sent.push(request.postDataJSON())
    return route.continue()
  })
  await page.goto(origin)
  const row = page.getByTestId('pick-row')
  const candidate = page.getByTestId('candidate-row')
  const saved = page.getByTestId('saved-ticket')
  const trial = page.getByRole('region', { name: '助手试用' })
  const send = button(trial, '模拟补齐')
  const result = trial.locator('.assistant-result .ball')
  const red = n => row.locator('[data-ball=red-' + n + ']').click()
  await expect(row).toHaveAttribute('data-code', '2026142')
  await expect(trial).toContainText('今日剩余 20 次')
  for (const n of [1, 2, 4]) await red(n)
  await send.click()
  await expect(trial).toContainText('今日剩余 19 次')
  await expect(result).toHaveCount(7)
  const ticket = await result.allTextContents()
  expect(ticket.at(-1)).toBe('08')
  await button(trial, '放到图上').click()
  await expect(chosen(candidate)).toHaveText(ticket)
  await button(page, '聚焦主选号行').click()
  await expect(chosen(row)).toHaveText(['01', '02', '04'])

  await switchAssistant(page, 'pause')
  await expect(trial).toContainText('助手试用已暂停')
  await expect(send).toBeDisabled()
  expect(sent).toHaveLength(1)
  const denied = await page.request.post(endpoint, {
    data: sent[0], headers: { 'Idempotency-Key': randomUUID() },
  })
  expect(denied.status()).toBe(503)
  expect((await denied.json()).error.code).toBe('ASSISTANT_DISABLED')

  // A07. One manual ticket and four random completions, all distinct from the AI row.
  await button(page, '标记工具').click()
  await page.locator('[data-code="2026141"] [data-ball=red-5]').click()
  await button(page, '完成标记').click()
  await expect(page.getByTestId('mark-circle')).toHaveCount(1)
  for (const n of [6, 9, 18]) await red(n)
  const expected = []
  for (let blue = 1; blue <= 5; blue++) {
    await row.locator('[data-ball=blue-' + blue + ']').click()
    if (blue !== 1) await button(page, '随机补齐').click()
    await expect(chosen(row)).toHaveCount(7)
    const balls = await chosen(row).allTextContents()
    expect(balls.at(-1)).toBe('0' + blue)
    expected.push('0' + blue, ...balls)
    await button(page, '加入号码单').click()
    await expect(saved).toHaveCount(blue)
    await expect(saved.last().locator('.ball')).toHaveText(balls)
    await expect(chosen(row)).toHaveCount(0)
  }
  for (const n of [11, 12, 13]) await red(n)
  const draft = ['11', '12', '13']
  await expect(chosen(row)).toHaveText(draft)
  await expect(chosen(candidate)).toHaveText(ticket)
  await expect(trial).toContainText('助手试用已暂停')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  const tag = mobile ? 'mobile' : 'desktop'
  await trial.screenshot({ path: directory + tag + '-paused.png' })
  if (mobile) await page.evaluate(() => {
    Object.assign(navigator, {
      canShare: data => data.files?.[0]?.type === 'image/png',
      share: async () => { throw new DOMException('cancel', 'AbortError') },
    })
  })
  const labels = await image(page, button(page, mobile ? '保存图片' : '预览图片'),
    '拾彩-双色球-2026142.png', 1158, async () => {
      const dialog = page.getByRole('dialog')
      if (mobile) {
        await button(dialog, '系统分享').tap()
        await expect(dialog).toContainText('已取消分享')
        await expect(dialog).not.toContainText(/已保存[到至]相册|保存成功/)
        await expect(page.getByTestId('export-preview')).toBeVisible()
      }
      await page.screenshot({ path: directory + tag + '-export.png' })
    })
  expect(labels).toContain('共 5 注')
  expect(labels.filter(text => /^\d\d$/.test(text))).toEqual(expected)
  expect(labels.join(' ')).not.toMatch(/AI|候选|助手|草稿/)
  await button(page, '关闭').click()
  expect(sent).toHaveLength(1)

  await switchAssistant(page, 'resume')
  await expect(trial).toContainText('今日剩余 19 次')
  await expect(send).toBeEnabled()
  await send.click()
  await expect(trial).toContainText('今日剩余 18 次')
  expect(sent).toHaveLength(2)
  expect(sent[1].draft.pick).toEqual({ reds: [11, 12, 13], blue: null })
  expect(await result.allTextContents()).toEqual(expect.arrayContaining(draft))
  await expect(chosen(candidate)).toHaveText(ticket)
  await page.reload()
  await expect(trial).toContainText('今日剩余 18 次')
  await expect(chosen(row)).toHaveText(draft)
  await expect(candidate).toHaveCount(0)
  await expect(result).toHaveCount(0)
  await expect(page.getByTestId('mark-circle')).toHaveCount(1)
  await expect(saved.locator('.ball')).toHaveText(expected.filter((_, i) => i % 8 !== 0))
  await page.close()
}

try {
  await exercise(false)
  await exercise(true)
  expect(errors).toEqual([])
} finally {
  pipe.close()
  await browser.close()
  clearTimeout(deadline)
}
