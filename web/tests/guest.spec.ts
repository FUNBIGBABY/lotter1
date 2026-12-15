import { randomUUID } from 'node:crypto'
import { appendFile, readFile } from 'node:fs/promises'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { components } from '../src/data/api.generated'
import { guestSite } from './guestSite'
import { expectNumberPng, observeImage } from './numberPng'

type Api = components['schemas']
type Issue = Api['Issue']
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const nonGuest = /演示模式|选号演示|跨期演练|模拟|查看示例|填入示例|手机试用|登录|注册|AI 助手|AI 选号|历史回放|揭晓结果/

// Keep the server timeline under the test's control across all three page loads.
// Only the public JSON endpoints are intercepted. HTML, scripts and PNG export are real.
async function feed(page: Page) {
  const base = Date.now()
  const date = (offset: number) => new Date(base + offset * 86400000).toISOString().slice(0, 10)
  const cutoff = (offset: number) => date(offset) + 'T17:00:00+08:00'
  const code = (n: number, offset: number) => date(offset).slice(0, 4) + String(n).padStart(3, '0')
  const first: Issue = {
    code: code(1, -4), previous_code: null, draw_date: date(-4), gap_before: false,
    schedule_state: 'pending', selection_from: null, cutoff_at: null,
    result_state: 'verified', version: 1, reds: [2, 4, 6, 8, 12, 14], blue: 3,
  }
  const last: Issue = { ...first, code: code(2, -2), previous_code: first.code, draw_date: date(-2), blue: 6 }
  const closing: Issue = {
    code: code(3, 0), previous_code: last.code, draw_date: date(0), gap_before: false,
    schedule_state: 'verified', selection_from: cutoff(-2), cutoff_at: cutoff(0),
    result_state: 'pending', version: null, reds: [], blue: null,
  }
  const next: Issue = {
    ...closing, code: code(4, 3), previous_code: closing.code, draw_date: date(3),
    selection_from: closing.cutoff_at, cutoff_at: cutoff(3),
  }
  const api = {
    source: 'snapshot' as Api['State']['source'], current: closing as Issue | null,
    generation: 1, calls: 0, history: [first, last],
  }
  const meta = () => ({ request_id: randomUUID(), source: api.source, generation: api.generation })
  await page.route('**/api/v1/state', route => {
    api.calls++
    return route.fulfill({ json: {
      ...meta(), current_issue: api.current, history_count: api.history.length,
      server_now: date(api.current === next ? 1 : -1) + 'T12:00:00+08:00',
      history_from: first.code, history_to: api.history.at(-1)!.code,
      latest_draw: [...api.history].reverse().find(d => d.result_state === 'verified')!,
      pending_issues: api.history.filter(d => d.result_state !== 'verified'),
    } satisfies Api['State'] })
  })
  await page.route('**/api/v1/draws?*', route => {
    api.calls++
    return route.fulfill({ json: {
      ...meta(), current_code: api.current?.code ?? null, draws: api.history,
    } satisfies Api['Draws'] })
  })
  async function publish(result: Issue) {
    api.current = next
    api.history = [first, last, result]
    api.generation++
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
  }
  return { api, closing, next, publish }
}

test('G09 正式包忽略调试参数，拒绝样本，安排未核实时仅允许临时试选和收藏', async ({ page }, info) => {
  test.setTimeout(90_000)
  const site = await guestSite(page, info)
  const { api, closing } = await feed(page)
  api.source = 'sample'
  await page.goto(site.url + '?source=api')
  await expect(page.getByRole('alert')).toContainText('来源')
  expect(api.calls).toBeGreaterThan(0)
  await expect(page.getByRole('link', { name: '查看本机号码单' })).toHaveAttribute('href', '/readonly.html')
  await expect(page.getByTestId('draw-row')).toHaveCount(0)
  await expect(page.getByTestId('pick-row')).toHaveCount(0)
  api.source = 'snapshot'
  await button(page, '重试').click()
  await expect(page.getByTestId('pick-row')).toHaveAttribute('data-code', closing.code)
  for (const name of ['使用指南', '分析记录']) {
    await button(page, name).click()
    await expect(page.getByRole('dialog')).toBeVisible()
    if (name === '分析记录') await expect(page.locator('.archive-list')).toBeVisible()
    await expect(page.locator('body')).not.toContainText(nonGuest)
    await button(page, '关闭').click()
  }
  api.current = null
  await page.goto(site.url + '?source=rollover')
  const trial = page.getByTestId('trial-row')
  await expect(trial).toBeVisible()
  await trial.locator('[data-ball="red-17"]').click()
  await expect(trial.locator('[aria-pressed=true] .digit')).toHaveText('17')
  await expect(button(page, '常用号码')).toBeEnabled()
  await expect(button(page, '加入号码单')).toHaveCount(0)
  await expect(page.locator('body')).not.toContainText(nonGuest)

  // A damaged primary script must not take down the reader, or get restored.
  const root = info.outputPath('release', 'public')
  const html = await readFile(root + '/index.html', 'utf8')
  const script = html.match(/src="(\/assets\/index-[\w-]+\.js)"/)![1]
  await appendFile(root + script, '/* corrupted test build */')
  await site.rollback()
  await page.reload()
  await expect(page.getByRole('heading', { name: /本机号码单/ })).toBeVisible()
  await expect(page.getByRole('status')).toContainText('还没有')
  await expect(site.restore()).rejects.toThrow('静态资源摘要不一致')
  await page.reload()
  await expect(page.getByRole('heading', { name: /本机号码单/ })).toBeVisible()
})

test('G09 五注跨期、延迟核对、撤回与更正后，同源切换只读包仍能导出，恢复后记录不丢', async ({ page }, info) => {
  test.setTimeout(90_000)
  const site = await guestSite(page, info)
  const { api, closing, next, publish } = await feed(page)
  const row = page.getByTestId('pick-row')
  const saved = page.getByTestId('saved-ticket')
  const draft = row.locator('[aria-pressed=true] .digit')
  const click = (name: string) => button(page, name).click()
  const choose = (id: string) => row.locator('[data-ball="' + id + '"]').click()
  const old = page.getByTestId('past-ticket')
  const result = page.getByTestId('past-result')
  const savedDraft = () => expect(page.getByTestId('book-status')).toContainText('已保存')
  await page.goto(site.url)
  await expect(row).toHaveAttribute('data-code', closing.code)
  for (const red of [1, 5, 8, 15, 23, 30]) await choose('red-' + red)
  for (const [i, blue] of [8, 2, 5, 7, 9].entries()) {
    if (i) await click('试选第1注')
    await choose('blue-' + blue)
    await click('加入号码单')
    await expect(saved).toHaveCount(i + 1)
  }
  const five = await saved.locator('.numbers .ball').allTextContents()
  await expect(page.locator('body')).not.toContainText(nonGuest)
  await page.getByRole('navigation').getByRole('button', { name: /号码单/ }).click()
  await expect(page.getByTestId('ticket-entry')).toHaveCount(5)
  await expect(page.getByRole('dialog')).not.toContainText(nonGuest)
  await click('关闭')
  await click('收藏第1注')
  await page.getByLabel('收藏名称').fill('跨期组合')
  await click('保存收藏')
  await expect(page.getByTestId('favorite-entry')).toContainText('跨期组合')
  await click('关闭')
  await choose('red-33')
  await savedDraft()

  await publish(closing)
  await expect(row).toHaveAttribute('data-code', next.code)
  await click('常用号码')
  await click('使用收藏第1组')
  await click('加入号码单')
  await expect(saved.locator('.ball')).toHaveText(five.slice(0, 7))
  await choose('red-31')
  await savedDraft()
  await page.getByTestId('past-open').click()
  await expect(page.getByTestId('past-sheet')).toContainText('等待开奖')
  await expect(old.locator('.ball')).toHaveText(five)
  const original: Issue = { ...closing, result_state: 'verified', version: 1, reds: [1, 3, 5, 15, 21, 22], blue: 8 }
  const corrected: Issue = { ...original, version: 2, blue: 9 }
  await publish(original)
  await expect(old.first()).toContainText('蓝球命中')
  await publish({ ...closing, result_state: 'review' })
  await expect(page.getByTestId('past-sheet')).toContainText('核验中')
  await expect(old.locator('[data-hit]')).toHaveCount(0)
  await expect(result).toHaveCount(0)
  await publish(corrected)
  await expect(old.last()).toContainText('蓝球命中')
  await expect(old.first()).toContainText('蓝球未中')
  await expect(result).toContainText('已更正')
  await publish(original) // A higher publication number cannot roll back this issue.
  await expect(page.getByTestId('issue-notice')).toHaveCount(1)
  await expect(result.locator('.blue')).toHaveText('09')
  await publish(corrected)
  await expect(page.getByTestId('issue-notice')).toHaveCount(0)

  await site.rollback()
  const calls = api.calls
  await page.reload()
  await expect(page.locator('body')).toContainText('本机号码单')
  await expect(page.locator('body')).toContainText('只读')
  await expect(row).toHaveCount(0)
  await expect(page.getByRole('button', { name: /加入号码单|编辑|移除|放弃|复制到|收藏|标记/ })).toHaveCount(0)
  const local = page.getByTestId('local-sheet')
  const previous = local.last()
  await expect(local).toHaveCount(2)
  await expect(local.first()).toHaveAttribute('data-code', next.code)
  await expect(local.first().getByTestId('local-ticket').locator('.ball')).toHaveText(five.slice(0, 7))
  await expect(local.first().getByTestId('local-draft').locator('.ball')).toHaveText('31')
  await expect(previous).toHaveAttribute('data-code', closing.code)
  await expect(previous.getByTestId('local-ticket').locator('.ball')).toHaveText(five)
  await expect(previous.getByTestId('local-draft').locator('.ball')).toHaveText('33')
  await page.setViewportSize({ width: 320, height: 710 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
  await expect(button(previous, '保存图片')).toBeVisible()
  await page.setViewportSize({ width: 1440, height: 960 })
  const labels = await observeImage(page)
  const [file] = await Promise.all([page.waitForEvent('download'), button(previous, '保存图片').click()])
  expect(file.suggestedFilename()).toBe('号码.png')
  expectNumberPng(await readFile(await file.path()), 5)
  expect(await labels.jsonValue()).toEqual(five)
  expect(api.calls).toBe(calls)

  await site.restore()
  await click('重新连接')
  await expect(row).toHaveAttribute('data-code', next.code)
  await expect(saved.locator('.ball')).toHaveText(five.slice(0, 7))
  await expect(draft).toHaveText('31')
  await click('常用号码')
  await expect(page.getByTestId('favorite-entry')).toContainText('跨期组合')
  await click('关闭')
  await page.getByTestId('past-open').click()
  await expect(old.locator('.ball')).toHaveText(five)
  await expect(page.getByTestId('past-draft').locator('.ball')).toHaveText('33')
  await expect(result.locator('.blue')).toHaveText('09')
  await expect(old.last()).toContainText('蓝球命中')
})
