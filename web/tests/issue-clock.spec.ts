import { expect, test, type Page } from '@playwright/test'
import type { components } from '../src/data/api.generated'

type Issue = components['schemas']['Issue']
const last: Issue = {
  code: '2026150', draw_date: '2026-12-29', previous_code: null, gap_before: false,
  schedule_state: 'pending', selection_from: null, cutoff_at: null,
  result_state: 'verified', version: 1, reds: [1, 3, 5, 20, 22, 32], blue: 11,
}
const closing: Issue = {
  code: '2026151', draw_date: '2026-12-31', previous_code: last.code, gap_before: false,
  schedule_state: 'verified', selection_from: '2026-12-29T18:00:00+08:00', cutoff_at: '2026-12-31T18:00:00+08:00',
  result_state: 'pending', version: null, reds: [], blue: null,
}
const upcoming: Issue = {
  ...closing, code: '2027001', draw_date: '2027-01-03', previous_code: closing.code,
  selection_from: closing.cutoff_at, cutoff_at: '2027-01-03T18:00:00+08:00',
}
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const ball = (page: Page) => page.getByTestId('pick-row').locator('[data-ball=red-2]')
const confirmed = (page: Page) => page.getByTestId('saved-ticket')

async function connect(page: Page, initial: Issue | null = closing) {
  const api = { active: initial, down: false, states: 0, windows: 0, expired: false, generation: 4 }
  await page.clock.install({ time: new Date('2040-01-01T00:00:00Z') }) // Device time is deliberately wrong.
  await page.route('**/api/v1/state', route => {
    api.states++
    if (api.down) return route.fulfill({ status: 503 })
    const pending = api.expired ? [closing] : []
    return route.fulfill({ json: {
      source: 'snapshot', generation: api.generation, current_issue: api.active,
      server_now: api.expired ? closing.cutoff_at : '2026-12-31T17:59:30+08:00',
      latest_draw: last, pending_issues: pending, history_count: pending.length + 1,
      history_from: last.code, history_to: pending.at(-1)?.code ?? last.code,
    } })
  })
  await page.route('**/api/v1/draws?*', route => {
    api.windows++
    return route.fulfill({ json: {
      source: 'snapshot', generation: api.generation, current_code: api.active?.code ?? null,
      draws: api.expired ? [last, closing] : [last],
    } })
  })
  await page.goto('/?source=api')
  if (initial) {
    await expect(ball(page)).toBeEnabled()
    await expect(page.locator('.cutoff-time')).toContainText('18:00:00')
  } else await expect(page.getByTestId('trial-row')).toBeVisible()
  return api
}

async function persist(page: Page) {
  await button(page, '随机一注').click()
  await button(page, '加入号码单').click()
  await expect(confirmed(page)).toHaveCount(1)
}

test('北京时间截止自动切期，跨年不推算期号，等候开奖也能保存', async ({ page }) => {
  const api = await connect(page)
  await persist(page)
  await ball(page).click()
  await expect(page.getByTestId('book-status')).toContainText('已保存')
  api.expired = true
  api.active = upcoming
  await page.clock.fastForward(30001)
  await expect(page.getByTestId('pick-row')).toHaveAttribute('data-code', upcoming.code)
  await expect(page.getByTestId('past-reminder')).toBeVisible()
  await expect(ball(page)).toHaveAttribute('aria-pressed', 'false')
  await persist(page)
  const reads = api.states
  await page.clock.fastForward(60010)
  await expect.poll(() => api.states).toBeGreaterThan(reads)
  expect(api.windows).toBe(2)
  await expect(confirmed(page)).toHaveCount(1)
})

test('编辑中到达截止且服务不可用时原注只读可导出，重连后拒绝过期快照', async ({ page }) => {
  const api = await connect(page)
  await persist(page)
  await button(page, '编辑第1注').click()
  await page.getByLabel('组合号码').fill('02 09 11 15 20 31 + 12')
  api.down = true
  await page.clock.fastForward(30001)
  await expect(button(page, '保存修改')).toBeDisabled()
  await button(page, '关闭').click()
  await expect(page.getByTestId('issue-notice')).toContainText('已截止')
  for (const name of ['加入号码单', '编辑第1注', '移除第1注']) await expect(button(page, name)).toBeDisabled()
  await expect(ball(page)).toBeDisabled()
  await expect(button(page, '保存图片')).toBeEnabled()
  api.down = false
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(page.getByTestId('issue-notice')).toContainText('等待更新')
  await expect(button(page, '编辑第1注')).toBeDisabled()
  api.active = upcoming
  api.expired = true
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await expect(page.getByTestId('pick-row')).toHaveAttribute('data-code', upcoming.code)
  await expect(page.getByTestId('past-open')).toBeVisible()
  api.active = closing
  api.expired = false
  await button(page, '核实期次').click()
  await expect(page.getByTestId('issue-notice')).toContainText('进度发生变化')
  await expect(page.getByTestId('pick-row')).toHaveAttribute('data-code', upcoming.code)
})

test('断网保留原期半注，重连若没有新安排可查阅上期，安排恢复再进入新期', async ({ page }) => {
  const api = await connect(page)
  await persist(page)
  await page.evaluate(() => window.dispatchEvent(new Event('offline')))
  await expect(button(page, '加入号码单')).toBeDisabled()
  await ball(page).click()
  await expect(page.getByTestId('book-status')).toContainText('已保存')
  api.active = null
  api.expired = true
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(page.getByTestId('trial-row')).toBeVisible()
  await page.getByTestId('past-open').click()
  await expect(page.getByTestId('past-ticket')).toHaveCount(1)
  await expect(page.getByTestId('past-draft')).toContainText('02')
  await expect(button(page, '复制到下一期')).toHaveCount(0)
  await button(page, '关闭').click()
  api.active = upcoming
  await page.clock.fastForward(61000)
  await expect(page.getByTestId('pick-row')).toHaveAttribute('data-code', upcoming.code)
  await expect(page.getByTestId('past-reminder')).toBeVisible()
})

test('切期后才收到旧期可写响应，禁止补录，保留旧期满注草稿', async ({ page }) => {
  const api = await connect(page)
  await button(page, '随机一注').click()
  await expect(page.getByTestId('book-status')).toContainText('已保存')
  const draft = await page.getByTestId('pick-row').locator('[aria-pressed=true] .digit').allTextContents()
  let resume!: () => void
  const wait = new Promise<void>(resolve => { resume = resolve })
  await page.route('**/api/v1/state', async route => {
    await wait
    await route.fulfill({ json: {
      source: 'snapshot', generation: 4, current_issue: closing, server_now: '2026-12-31T17:59:31+08:00',
      latest_draw: last, pending_issues: [], history_count: 1, history_from: last.code, history_to: last.code,
    } })
  }, { times: 1 })
  const pending = page.waitForRequest('**/api/v1/state')
  try {
    await button(page, '加入号码单').click()
    await pending
    api.expired = true
    api.active = upcoming
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await expect(page.getByTestId('issue-notice')).toContainText('正在保存原期记录')
  } finally {
    resume()
  }
  await expect(page.getByTestId('pick-row')).toHaveAttribute('data-code', upcoming.code)
  await expect(confirmed(page)).toHaveCount(0)
  await page.getByTestId('past-open').click()
  await expect(page.getByTestId('past-draft').locator('.numbers .ball')).toHaveText(draft)
  await expect(page.getByTestId('past-ticket')).toHaveCount(0)
})

test('临时试选未保存时提示确认，自动刷新不直接清空或带入新期', async ({ page }) => {
  const api = await connect(page, null)
  await button(page, '随机一注').click()
  api.active = closing
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
  await expect(page.getByTestId('issue-notice')).toContainText('未保存')
  page.once('dialog', dialog => dialog.dismiss())
  await button(page, '继续切期').click()
  await expect(page.getByTestId('trial-row').locator('[aria-pressed=true]')).toHaveCount(7)
  page.once('dialog', dialog => dialog.accept())
  await button(page, '继续切期').click()
  await expect(ball(page)).toBeEnabled()
  await expect(page.getByTestId('pick-row').locator('[aria-pressed=true]')).toHaveCount(0)
  await expect(confirmed(page)).toHaveCount(0)
})

test('保存草稿中断时旧页暂留，重试落盘后再切期，原稿仍能查看', async ({ page }) => {
  const api = await connect(page)
  await page.evaluate(() => {
    const original = IDBObjectStore.prototype.add
    IDBObjectStore.prototype.add = function (...args) {
      const request = original.apply(this, args)
      if (this.name === 'drafts') {
        IDBObjectStore.prototype.add = original
        request.addEventListener('success', () => this.transaction.abort())
      }
      return request
    }
  })
  await ball(page).click()
  await expect(page.getByTestId('book-status')).toContainText('未保存')
  api.active = upcoming
  api.expired = true
  await button(page, '核实期次').click()
  await expect(page.getByTestId('issue-notice')).toContainText('未保存')
  await expect(ball(page)).toHaveAttribute('aria-pressed', 'true')
  await expect(button(page, '取消已选红球 02')).toBeDisabled()
  await expect(button(page, '加入号码单')).toBeDisabled()
  await button(page, '重试保存').click()
  await expect(page.getByTestId('pick-row')).toHaveAttribute('data-code', upcoming.code)
  await page.getByTestId('past-open').click()
  await expect(page.getByTestId('past-draft')).toContainText('02')
  await expect(page.getByTestId('past-ticket')).toHaveCount(0)
})

test('本机演练在手机视口切期、复制与模拟开奖更正，和普通演示分库且不请求后端', async ({ page }) => {
  const requests: string[] = []
  page.on('request', request => {
    if (request.url().includes('/api/v1/')) requests.push(request.url())
  })
  await page.setViewportSize({ width: 320, height: 710 })
  await page.goto('/?source=rollover')
  const ticket = ['01', '05', '08', '15', '23', '30', '08']
  await button(page, '填入示例').click()
  await expect(button(page, '填入示例')).toHaveCount(0)
  await expect(confirmed(page)).toHaveCount(0)
  await button(page, '加入号码单').click()
  await expect(confirmed(page).locator('.numbers .ball')).toHaveText(ticket)
  await ball(page).click()
  await button(page, '模拟截止').click()
  await expect(page.getByTestId('pick-row')).toHaveAttribute('data-code', '2026143')
  await button(page, '处理草稿').click()
  await expect(page.getByTestId('past-ticket')).toHaveCount(1)
  await button(page, '复制到下一期').click()
  await expect(ball(page)).toHaveAttribute('aria-pressed', 'true')
  await page.getByTestId('past-open').click()
  const sheet = page.getByTestId('past-sheet')
  await sheet.getByRole('button', { name: '模拟开奖' }).click()
  await expect(page.locator('.latest')).toContainText('2026142')
  await expect(page.locator('.past-strip')).toContainText('已开奖')
  await expect(ball(page)).toHaveAttribute('aria-pressed', 'true')
  const result = page.getByTestId('past-result')
  const saved = page.getByTestId('past-ticket')
  for (const blue of ['08', '09']) {
    if (blue === '09') await sheet.getByRole('button', { name: '模拟更正' }).click()
    await expect(page.locator('.latest .blue')).toHaveText(blue)
    await expect(result.locator('.numbers .blue')).toHaveText(blue)
    await expect(result.locator('time')).toContainText(blue === '08' ? '08:00' : '08:15')
    if (blue === '09') {
      await expect(result).toContainText('已更正')
      await expect(result).toContainText('版本 2')
    }
    await expect(saved.locator('.numbers .ball')).toHaveText(ticket)
    await expect(saved.locator('.red[data-hit=true]')).toHaveText(['01', '05', '15'])
    await expect(saved.locator('.blue')).toHaveAttribute('data-hit', String(blue === '08'))
    await expect(ball(page)).toHaveAttribute('aria-pressed', 'true')
  }
  await button(page, '关闭').click()
  await page.reload()
  await expect(button(page, '重新演练')).toBeVisible()
  await expect(page.locator('.latest .blue')).toHaveText('09')
  await expect(ball(page)).toHaveAttribute('aria-pressed', 'true')
  await page.goto('/')
  await expect(ball(page)).toBeEnabled()
  await expect(ball(page)).toHaveAttribute('aria-pressed', 'false')
  await expect(page.getByTestId('past-open')).toHaveCount(0)
  expect(requests).toEqual([])
})
