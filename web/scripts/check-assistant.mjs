// Invoke through api/tests/check_assistant.py with an isolated mock and ledger.
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { chromium, expect, webkit } from '@playwright/test'

const [engine, origin] = process.argv.slice(2)
if (!['chrome', 'webkit'].includes(engine) || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) {
  throw new Error('Run through the isolated A15 preview')
}
const output = 'test-results/assistant-' + engine + '/'
await mkdir(output, { recursive: true })
const system = existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
const browser = engine === 'webkit' ? await webkit.launch() :
  await chromium.launch({ channel: system ? 'chrome' : undefined })
const button = (page, name) => page.getByRole('button', { name, exact: true })
const trial = page => page.getByRole('region', { name: '助手试用' })
const suggest = origin + '/api/v1/assistant/suggest'
const errors = []

async function guest(mobile) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 360, height: 800 } : { width: 1366, height: 900 },
    hasTouch: mobile, isMobile: mobile,
  })
  context.setDefaultTimeout(8000)
  context.on('weberror', () => errors.push('page error'))
  const sent = []
  context.on('request', request => {
    if (request.url().startsWith('http') && new URL(request.url()).origin !== origin) errors.push('unexpected origin')
    if (request.method() !== 'GET') {
      if (request.url() === suggest) sent.push(request)
      else errors.push('unexpected write')
    }
  })
  const page = await context.newPage()
  await page.goto(origin)
  const panel = trial(page)
  const row = page.getByTestId('pick-row')
  const run = button(page, '模拟补齐')
  const result = panel.locator('.assistant-result .ball')
  const tag = mobile ? 'mobile' : 'desktop'
  await expect(panel).toContainText('今日剩余 1 次')
  await expect(run).toBeEnabled()
  await expect(page.getByText('历史回放', { exact: true })).toHaveCount(0)
  await row.locator('[data-ball=red-1]').click()
  await expect(row.locator('[aria-pressed=true] .digit')).toHaveText('01')
  await panel.screenshot({ path: output + tag + '-before.png' })
  if (mobile) await run.tap()
  else await run.click()
  await expect(panel).toContainText('今日剩余 0 次')
  await expect(panel).toContainText('今日次数已用完')
  await expect(run).toBeDisabled()
  await expect(result).toHaveCount(7)
  await expect(result.first()).toHaveText('01')
  await expect(row.locator('[aria-pressed=true] .digit')).toHaveText('01')
  await expect(page.getByTestId('saved-ticket')).toHaveCount(0)
  await panel.screenshot({ path: output + tag + '-after.png' })
  await panel.evaluate(el => el.scrollIntoView({ block: 'center' }))
  await page.screenshot({ path: output + tag + '-chart.png' })
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth &&
    document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  expect(sent).toHaveLength(1)
  const data = sent[0].postDataJSON()
  const key = sent[0].headers()['idempotency-key']
  expect(key).toBeTruthy()
  expect(data.draft.pick).toEqual({ reds: [1], blue: null })
  for (const [id, code, status] of [[key, 'REQUEST_COMPLETED', 409], [randomUUID(), 'QUOTA_EXHAUSTED', 429]]) {
    const response = await context.request.post(suggest, { data, headers: { 'Idempotency-Key': id } })
    expect(response.status()).toBe(status)
    expect((await response.json()).error.code).toBe(code)
  }
  const original = await result.allTextContents()
  await button(page, '刷新额度').click()
  await expect(button(page, '刷新额度')).toBeEnabled()
  await expect(result).toHaveText(original)
  await row.locator('[data-ball=blue-5]').click()
  await button(page, '随机补齐').click()
  await button(page, '加入号码单').click()
  const saved = page.getByTestId('saved-ticket').locator('.ball')
  await expect(saved).toHaveCount(7)
  await expect(saved.last()).toHaveText('05')
  await expect(result).toHaveText(original)
  if (mobile) await button(page, '保存图片').tap()
  else await button(page, '预览图片').click()
  await expect(page.getByTestId('export-preview')).toHaveJSProperty('naturalWidth', 1080)
  await expect(page.getByTestId('export-preview')).toHaveJSProperty('naturalHeight', 200)
  const [download] = await Promise.all([page.waitForEvent('download'), button(page, '下载图片').click()])
  expect(download.suggestedFilename()).toBe('号码.png')
  const png = await readFile(await download.path())
  expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1080, 200])
  await page.reload()
  await expect(panel).toContainText('今日剩余 0 次')
  await expect(saved).toHaveCount(7)
  await expect(result).toHaveCount(0)
  expect(sent).toHaveLength(1)
  await context.close()
  return data
}

try {
  await guest(false)
  const data = await guest(true)
  // Two successful calls cost one unit apiece. One budget unit is left,
  // which cannot cover the two units required for the next reservation.
  const other = await browser.newPage()
  await other.goto(origin)
  await expect(trial(other)).toContainText('今日剩余 1 次')
  await expect(trial(other)).toContainText('预算')
  await expect(button(other, '模拟补齐')).toBeDisabled()
  const refused = await other.request.post(suggest, { data, headers: { 'Idempotency-Key': randomUUID() } })
  expect(refused.status()).toBe(429)
  expect((await refused.json()).error.code).toBe('BUDGET_EXHAUSTED')
  await button(other, '随机一注').click()
  await button(other, '加入号码单').click()
  await expect(other.getByTestId('saved-ticket')).toHaveCount(1)
  expect(errors).toEqual([])
} finally {
  await browser.close()
}
