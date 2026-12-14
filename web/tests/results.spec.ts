import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { components } from '../src/data/api.generated'

type Schema = components['schemas']
type Issue = Schema['Issue']
type Metadata = 'request_id' | 'generation' | 'source'
const first: Issue = {
  code: '2026141', draw_date: '2026-12-08', previous_code: null, gap_before: false,
  schedule_state: 'pending', selection_from: null, cutoff_at: null,
  result_state: 'verified', version: 1, reds: [10, 15, 20, 28, 32, 33], blue: 1,
  result_checked_at: '2026-12-08T21:30:00+08:00',
}
const waiting: Issue = {
  code: '2026142', draw_date: '2026-12-10', previous_code: first.code, gap_before: false,
  schedule_state: 'verified', selection_from: '2026-12-08T17:00:00+08:00', cutoff_at: '2026-12-10T17:00:00+08:00',
  result_state: 'pending', version: null, reds: [], blue: null, result_checked_at: null,
}
const published: Issue = {
  ...waiting, result_state: 'verified', version: 1, reds: [1, 3, 5, 15, 21, 22], blue: 8,
  result_checked_at: '2026-12-11T08:00:00+08:00',
}
const corrected: Issue = { ...published, version: 2, blue: 9, result_checked_at: '2026-12-11T00:15:00Z' }
const current: Issue = {
  ...waiting, code: '2026143', draw_date: '2026-12-13', previous_code: waiting.code,
  selection_from: waiting.cutoff_at, cutoff_at: '2026-12-13T17:00:00+08:00',
}
const ticket = ['01', '05', '08', '15', '23', '30', '08']
const other = ['02', '04', '06', '07', '08', '09', '09']
const row = (page: Page) => page.locator('[data-testid="draw-row"][data-code="2026142"]')
const saved = (page: Page) => page.getByTestId('saved-ticket').locator('.numbers .ball')
const draft = (page: Page) => page.getByTestId('pick-row').locator('[aria-pressed=true] .digit')
const ball = (page: Page, id: string) => page.getByTestId('pick-row').locator('[data-ball="' + id + '"]')

async function confirm(page: Page, numbers = ticket) {
  for (const red of numbers.slice(0, 6)) await ball(page, 'red-' + Number(red)).click()
  await ball(page, 'blue-' + Number(numbers[6])).click()
  await page.getByRole('button', { name: '加入号码单', exact: true }).click()
  await expect(page.getByTestId('saved-ticket').last().locator('.numbers .ball')).toHaveText(numbers)
  await expect(draft(page)).toHaveCount(0)
}

async function setup(page: Page) {
  let history = [first]
  let active = waiting
  let generation = 1
  function reply(body: Omit<Schema['State'], Metadata> | Omit<Schema['Draws'], Metadata>) {
    const id = randomUUID()
    return { headers: { 'X-Request-ID': id, 'Cache-Control': 'no-store' },
      json: { request_id: id, generation, source: 'snapshot', ...body } }
  }
  await page.route('**/api/v1/state', route => route.fulfill(reply({
    current_issue: active, server_now: active.code === waiting.code ? '2026-12-09T20:00:00+08:00'
      : active.code === current.code ? '2026-12-11T10:00:00+08:00' : '2026-12-14T10:00:00+08:00',
    latest_draw: [...history].reverse().find(d => d.result_state === 'verified')!,
    pending_issues: history.filter(d => d.result_state !== 'verified'),
    history_count: history.length, history_from: first.code, history_to: history.at(-1)!.code,
  })))
  await page.route('**/api/v1/draws?*', route => route.fulfill(reply({ current_code: active.code, draws: history })))
  await page.goto('/?source=api')
  await expect(page.getByTestId('pick-row')).toHaveAttribute('data-code', waiting.code)
  return async (result: Issue, options: { reject?: boolean; newer?: Issue } = {}) => {
    generation++
    const { newer } = options
    history = newer ? [first, result, newer] : [first, result]
    active = newer ? { ...current, code: '2026144', draw_date: '2026-12-15', previous_code: current.code,
      selection_from: current.cutoff_at, cutoff_at: '2026-12-15T17:00:00+08:00' } : current
    // Recheck in place, including while the native modal makes background controls inert.
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    if (options.reject) return expect(page.getByTestId('issue-notice')).toBeVisible()
    await expect(page.locator('.draw-source')).toContainText('版本 ' + generation)
    await expect(page.getByTestId('issue-notice')).toHaveCount(0)
    await expect(page.getByTestId('pick-row')).toHaveAttribute('data-code', active.code)
  }
}

test('A12、A20 待开奖时保存新期号码，保持上期弹窗打开，公布与更正只更新原期逐注命中', async ({ page }) => {
  const update = await setup(page)
  await confirm(page)
  await confirm(page, other)
  await ball(page, 'red-1').click()
  await expect(page.getByTestId('book-status')).toContainText('已保存')
  await update(waiting)
  await confirm(page, other)
  await ball(page, 'red-31').click()
  await expect(page.getByTestId('book-status')).toContainText('已保存')
  await page.getByTestId('past-open').click()
  const sheet = page.getByTestId('past-sheet')
  const result = sheet.getByTestId('past-result')
  const entries = sheet.getByTestId('past-ticket')
  const oldDraft = sheet.getByTestId('past-draft')
  await expect(sheet).toContainText('等待开奖')
  await expect(result).toHaveCount(0)
  await expect(entries.locator('[data-hit]')).toHaveCount(0)

  async function verify(blue: '08' | '09') {
    await expect(result.locator('.numbers .ball')).toHaveText(['01', '03', '05', '15', '21', '22', blue])
    await expect(entries).toHaveCount(2)
    await expect(entries.locator('.numbers .ball')).toHaveText([...ticket, ...other])
    await expect(entries.first()).toContainText('命中 3 个红球')
    await expect(entries.first().locator('.red[data-hit=true]')).toHaveText(['01', '05', '15'])
    await expect(entries.last()).toContainText('命中 0 个红球')
    await expect(entries.last().locator('.red[data-hit=true]')).toHaveCount(0)
    await expect(entries.locator('.blue[data-hit=true]')).toHaveText(blue)
    await expect(entries.first()).toContainText(blue === '08' ? '蓝球命中' : '蓝球未中')
    await expect(entries.last()).toContainText(blue === '09' ? '蓝球命中' : '蓝球未中')
    await expect(oldDraft.locator('.ball')).toHaveText('01')
    await expect(oldDraft.locator('[data-hit]')).toHaveCount(0)
    await expect(row(page).locator('.blue[data-hit=true]')).toHaveText(blue)
    await expect(page.locator('.latest .blue')).toHaveText(blue)
    await expect(saved(page)).toHaveText(other)
    await expect(draft(page)).toHaveText(['31'])
  }
  await update(published)
  await verify('08')
  await update(corrected)
  await verify('09')
  await expect(page.locator('.past-strip')).toContainText('已核对 2 注')
  await expect(result).toContainText('已更正')
  await expect(result).toContainText('版本 2')
  await expect(result).toContainText('08:15')
  await update(corrected)
  await verify('09')
  await page.reload()
  await page.getByTestId('past-open').click()
  await verify('09')
})

test('已公布结果转为核验中时撤下旧号码、版本和命中，重新核实后恢复', async ({ page }) => {
  const update = await setup(page)
  await confirm(page)
  await update(published)
  await page.getByTestId('past-open').click()
  const sheet = page.getByTestId('past-sheet')
  await expect(sheet.getByTestId('past-ticket')).toContainText('蓝球命中')
  await update({ ...waiting, result_state: 'review' })
  await expect(sheet).toContainText('核验中')
  await expect(sheet).not.toContainText(/命中|版本 1/)
  await expect(sheet.getByTestId('past-result')).toHaveCount(0)
  await expect(sheet.locator('[data-hit]')).toHaveCount(0)
  await expect(sheet.getByTestId('past-ticket').locator('.ball')).toHaveText(ticket)
  await expect(row(page).locator('[data-hit=true]')).toHaveCount(0)
  await expect(page.locator('.latest')).toContainText(first.code)
  await update(corrected)
  await expect(sheet.getByTestId('past-ticket')).toContainText('蓝球未中')
})

for (const [label, stale] of [['低版本', published], ['同版本不同号码', { ...corrected, blue: 12 }]] as const) {
  test('发布批次递增但单期结果为' + label + '，仍保留上次已核实的开奖和命中', async ({ page }) => {
    const update = await setup(page)
    await confirm(page)
    await update(corrected)
    await page.getByTestId('past-open').click()
    await expect(page.getByTestId('past-ticket')).toContainText('蓝球未中')
    await update(stale, { reject: true })
    await expect(page.getByTestId('past-result').locator('.blue')).toHaveText('09')
    await expect(page.getByTestId('past-ticket')).toContainText('蓝球未中')
    await expect(row(page).locator('.blue[data-hit=true]')).toHaveText('09')
    await expect(page.locator('.latest .blue')).toHaveText('09')
    await update(corrected)
  })
}

test('更正较早一期时不改变已打开的另一期命中或最新开奖', async ({ page }) => {
  const update = await setup(page)
  await confirm(page)
  await update(published)
  await confirm(page)
  const newer: Issue = { ...current, reds: [1, 5, 8, 15, 23, 30], blue: 8, version: 1,
    result_state: 'verified', result_checked_at: '2026-12-13T21:30:00+08:00' }
  await update(published, { newer })
  await page.getByTestId('past-open').click()
  const choose = page.getByLabel('查看期号')
  const entry = page.getByTestId('past-ticket')
  await expect(entry).toContainText('命中 6 个红球')
  await update(corrected, { newer })
  await expect(choose).toHaveValue(current.code)
  await expect(entry).toContainText('蓝球命中')
  await expect(page.locator('.latest .blue')).toHaveText('08')
  await choose.selectOption(waiting.code)
  await expect(entry).toContainText('命中 3 个红球')
  await expect(entry).toContainText('蓝球未中')
  await choose.selectOption(current.code)
  await expect(entry).toContainText('命中 6 个红球')
  await expect(entry).toContainText('蓝球命中')
})
