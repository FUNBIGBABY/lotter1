import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { components } from '../src/data/api.generated'
import { expectNumberPng, observeImage } from './numberPng'

type Schema = components['schemas']
type Issue = Schema['Issue']
const latest: Issue = {
  code: '2025001', draw_date: '2025-01-02', previous_code: null, gap_before: false,
  result_state: 'verified', version: 1, reds: [1, 3, 7, 10, 17, 33], blue: 5,
  schedule_state: 'pending', selection_from: null, cutoff_at: null,
}
const previous: Issue = {
  code: '2025002', draw_date: '2025-01-05', previous_code: latest.code, gap_before: false,
  result_state: 'pending', version: null, reds: [], blue: null, schedule_state: 'verified',
  selection_from: '2025-01-02T18:00:00+08:00', cutoff_at: '2025-01-05T18:00:00+08:00',
}
const next: Issue = {
  ...previous, code: '2025003', draw_date: '2025-01-07', previous_code: previous.code,
  selection_from: previous.cutoff_at, cutoff_at: '2025-01-07T18:00:00+08:00',
}
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const ball = (page: Page, id: string) => page.getByTestId('pick-row').locator('[data-ball="' + id + '"]')
const chosen = (page: Page) => page.getByTestId('pick-row').locator('[aria-pressed=true] .digit')
const saved = (page: Page) => page.getByTestId('saved-ticket')
const persisted = (page: Page) => expect(page.getByTestId('book-status')).toContainText('已保存')

// A time boundary can change the open issue without a new snapshot or a new result.
async function setup(page: Page) {
  let active = previous
  const history = [latest]
  function reply(body: Omit<Schema['State'], 'request_id'> | Omit<Schema['Draws'], 'request_id'>) {
    const id = randomUUID()
    return { headers: { 'X-Request-ID': id, 'Cache-Control': 'no-store' }, json: { request_id: id, ...body } }
  }
  await page.context().route('**/api/v1/state', route => route.fulfill(reply({
    source: 'snapshot', generation: 1, server_now: active.selection_from!, current_issue: active,
    latest_draw: latest, pending_issues: history.slice(1), history_count: history.length,
    history_from: latest.code, history_to: history.at(-1)!.code,
  })))
  await page.context().route('**/api/v1/draws?*', route => route.fulfill(reply({
    source: 'snapshot', generation: 1, current_code: active.code, draws: history,
  })))
  await page.goto('/?source=api')
  const row = page.getByTestId('pick-row')
  await expect(row).toHaveAttribute('data-code', previous.code)
  return async () => {
    await persisted(page)
    history.push(previous)
    active = next
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await expect(row).toHaveAttribute('data-code', next.code)
    await expect(page.getByTestId('past-reminder')).toBeVisible()
    await expect(chosen(page)).toHaveCount(0)
    await expect(saved(page)).toHaveCount(0)
  }
}

async function saveTicket(page: Page, blue: number, count = 1) {
  await ball(page, 'blue-' + blue).click()
  await button(page, '随机补齐').click()
  await button(page, '加入号码单').click()
  await expect(saved(page)).toHaveCount(count)
}

async function openPrevious(page: Page, tickets: string[]) {
  await page.getByTestId('past-open').click()
  const sheet = page.getByTestId('past-sheet')
  await expect(sheet).toContainText(previous.code)
  await expect(sheet.getByTestId('past-ticket').locator('.numbers .ball')).toHaveText(tickets)
  return sheet
}

test('A18 持续打开至切期，原期五注等待开奖且只读，保存新注后仍能单独导出原期', async ({ page }) => {
  const rollover = await setup(page)
  for (let i = 1; i <= 5; i++) await saveTicket(page, i, i)
  const tickets = await saved(page).locator('.numbers .ball').allTextContents()
  await ball(page, 'red-31').click()
  await rollover()
  await expect(page.getByTestId('draw-row').last()).toContainText('待开奖')
  await saveTicket(page, 16)
  const sheet = await openPrevious(page, tickets)
  await expect(sheet).toContainText(/已截止.*等待开奖/)
  await expect(sheet.getByTestId('past-draft').locator('.numbers .ball')).toHaveText(['31'])
  await expect(sheet.getByRole('button', { name: /编辑|移除|加入号码单|撤销删除/ })).toHaveCount(0)
  const labels = await observeImage(page)
  await button(sheet, '预览图片').click()
  const preview = page.getByTestId('export-preview')
  await expect(preview).toHaveJSProperty('naturalWidth', 1080)
  const alt = await preview.getAttribute('alt')
  expect(alt).toContain('第 ' + previous.code + ' 期')
  expect(alt).toContain('共 5 注')
  expect(alt?.split('。').slice(1).flatMap(row => row.match(/\d{2}/g) ?? [])).toEqual(tickets)
  const [file] = await Promise.all([page.waitForEvent('download'), button(page, '下载图片').click()])
  expect(file.suggestedFilename()).toBe('号码.png')
  expectNumberPng(await readFile(await file.path()), 5)
  expect(await labels.jsonValue()).toEqual(tickets)
  await button(page, '关闭').click()
  await expect(saved(page).locator('.numbers .blue')).toHaveText('16')
})

test('窄屏复制前另一页已写入新期草稿，拒绝覆盖且原期草稿仍可处理', async ({ page, context }) => {
  await page.setViewportSize({ width: 320, height: 710 })
  const rollover = await setup(page)
  await saveTicket(page, 1)
  const tickets = await saved(page).locator('.numbers .ball').allTextContents()
  await ball(page, 'red-2').click()
  await rollover()
  const sheet = await openPrevious(page, tickets)
  const copy = button(sheet, '复制到下一期')
  await expect(copy).toBeEnabled()
  const other = await context.newPage()
  await other.goto('/?source=api')
  await ball(other, 'red-3').click()
  await persisted(other)
  await copy.click()
  await expect(page.getByRole('dialog')).toContainText('草稿已在其他页面更新')
  await button(sheet, '重新读取记录').click()
  await expect(sheet.getByRole('alert')).toHaveCount(0)
  await button(page, '关闭').click()
  await button(page, '载入本机记录').click()
  await expect(chosen(page)).toHaveText(['03'])
  await expect(page.getByTestId('past-reminder')).toBeVisible()
  await openPrevious(page, tickets)
  await expect(sheet.getByTestId('past-draft').locator('.numbers .ball')).toHaveText(['02'])
})

for (const full of [false, true]) {
  for (const action of ['复制到下一期', '保留原草稿', '放弃草稿']) {
    test('A19 ' + (full ? '满注' : '半注') + '跨期后' + action + '，刷新后两期正式区互不影响', async ({ page }) => {
      const rollover = await setup(page)
      await saveTicket(page, 1)
      const tickets = await saved(page).locator('.numbers .ball').allTextContents()
      await button(page, '锁定').click()
      await ball(page, 'red-8').click()
      await ball(page, 'blue-8').click()
      await button(page, '排除').click()
      await ball(page, 'red-16').click()
      if (full) await button(page, '随机补齐').click()
      await expect(chosen(page)).toHaveCount(full ? 7 : 2)
      const draft = await chosen(page).allTextContents()
      await rollover()
      await saveTicket(page, 2)
      const current = await saved(page).locator('.numbers .ball').allTextContents()
      const copy = action === '复制到下一期'
      if (!copy || full) {
        await ball(page, 'red-3').click()
        await persisted(page)
      }
      const sheet = await openPrevious(page, tickets)
      const oldDraft = sheet.getByTestId('past-draft')
      await expect(oldDraft.locator('.numbers .ball')).toHaveText(draft)
      await button(sheet, action).click()
      if (copy && full) {
        await button(sheet, '取消').click()
        await expect(chosen(page)).toHaveText(['03'])
        await button(sheet, action).click()
        await button(sheet, '替换当前草稿').click()
      } else if (action === '放弃草稿') {
        await button(sheet, '取消').click()
        await expect(oldDraft.locator('.numbers .ball')).toHaveText(draft)
        await button(sheet, action).click()
        await button(sheet, '确认放弃').click()
      }
      await expect(page.getByRole('dialog')).toHaveCount(0)
      await expect(page.getByTestId('past-reminder')).toBeHidden()
      await expect(chosen(page)).toHaveText(copy ? draft : ['03'])
      await page.reload()
      await expect(saved(page).locator('.numbers .ball')).toHaveText(current)
      await expect(chosen(page)).toHaveText(copy ? draft : ['03'])
      await expect(page.getByTestId('pick-row').locator('[data-locked=true],[data-excluded=true]')).toHaveCount(0)
      await openPrevious(page, tickets)
      await expect(page.getByTestId('past-reminder')).toBeHidden()
      if (action === '放弃草稿') await expect(oldDraft).toHaveCount(0)
      else await expect(oldDraft.locator('.numbers .ball')).toHaveText(draft)
    })
  }
}
