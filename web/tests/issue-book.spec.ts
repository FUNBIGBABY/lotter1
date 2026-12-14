import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { components } from '../src/data/api.generated'

type Schema = components['schemas']
type Issue = Schema['Issue']
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const ball = (page: Page, id: string) => page.getByTestId('pick-row').locator('[data-ball="' + id + '"]')
const chosen = (page: Page) => page.getByTestId('pick-row').locator('[aria-pressed=true] .digit')
const saved = (page: Page) => page.getByTestId('saved-ticket').locator('.numbers .ball')
const persisted = (page: Page) => expect(page.getByTestId('book-status')).toContainText('已保存')
const reds = [1, 5, 8, 15, 23, 30]
const ticket = ['01', '05', '08', '15', '23', '30', '08']

// Keep each simulated schedule stable across reloads and any pre-write state checks.
async function mockSchedule(page: Page) {
  const draws: Issue[] = ['02', '05', '07'].map((day, i) => ({
    code: '202500' + (i + 1), draw_date: '2025-01-' + day, previous_code: i ? '202500' + i : null,
    gap_before: false, result_state: 'verified', version: 1, reds: [1, 3, 7, 10, 17, 33], blue: 5,
    schedule_state: 'pending', selection_from: null, cutoff_at: null,
  }))
  let index = 1
  function reply(body: Omit<Schema['State'], 'request_id'> | Omit<Schema['Draws'], 'request_id'>) {
    const id = randomUUID()
    return { headers: { 'X-Request-ID': id, 'Cache-Control': 'no-store' }, json: { request_id: id, ...body } }
  }
  await page.route('**/api/v1/state', route => {
    const last = draws[index - 1]
    const current = draws[index]
    return route.fulfill(reply({
      source: 'snapshot', generation: index, server_now: last.draw_date + 'T23:00:00+08:00',
      current_issue: { ...current, schedule_state: 'verified', result_state: 'pending', version: null,
        selection_from: last.draw_date + 'T18:00:00+08:00', cutoff_at: current.draw_date + 'T18:00:00+08:00',
        reds: [], blue: null },
      latest_draw: last, pending_issues: [], history_count: index, history_from: draws[0].code, history_to: last.code,
    }))
  })
  await page.route('**/api/v1/draws?*', route => route.fulfill(reply({
    source: 'snapshot', generation: index, current_code: draws[index].code, draws: draws.slice(0, index),
  })))
  function setIssue(issue: 2 | 3) {
    index = issue - 1
  }
  async function open(issue: 2 | 3) {
    setIssue(issue)
    await page.goto('/?source=api')
    await expect(page.getByTestId('pick-row')).toHaveAttribute('data-code', draws[index].code)
    await expect(ball(page, 'red-1')).toBeEnabled()
  }
  return { open, setIssue }
}

async function addTicket(page: Page) {
  for (const n of reds) await ball(page, 'red-' + n).click()
  await ball(page, 'blue-8').click()
  await button(page, '加入号码单').click()
  await expect(saved(page)).toHaveText(ticket)
  await expect(chosen(page)).toHaveCount(0)
}

test('A05 快照期换号、撤销和恢复保留两个 08 及排除规则，刷新后仍生效', async ({ page }) => {
  const { open } = await mockSchedule(page)
  await open(2)
  await button(page, '锁定').click()
  await ball(page, 'red-8').click()
  await ball(page, 'blue-8').click()
  await button(page, '排除').click()
  await ball(page, 'red-16').click()
  async function constrained() {
    await expect(chosen(page)).toHaveCount(7)
    for (const id of ['red-8', 'blue-8']) {
      await expect(ball(page, id)).toHaveAttribute('data-locked', 'true')
      await expect(ball(page, id)).toHaveAttribute('aria-pressed', 'true')
    }
    await expect(ball(page, 'red-16')).toHaveAttribute('data-excluded', 'true')
    await expect(ball(page, 'red-16')).toHaveAttribute('aria-pressed', 'false')
    return chosen(page).allTextContents()
  }
  await button(page, '随机补齐').click()
  const first = await constrained()
  await button(page, '换一注').click()
  const second = await constrained()
  expect(second).not.toEqual(first)
  await button(page, '撤销选号').click()
  expect(await constrained()).toEqual(first)
  await button(page, '恢复选号').click()
  expect(await constrained()).toEqual(second)
  await persisted(page)
  await page.reload()
  expect(await constrained()).toEqual(second)
})

test('A06 倒序重选实时提示重复，换蓝球后解除，刷新恢复原注和新草稿', async ({ page }) => {
  const { open } = await mockSchedule(page)
  await open(2)
  await addTicket(page)
  const hint = page.getByTestId('duplicate-hint')
  for (const n of [...reds].reverse()) await ball(page, 'red-' + n).click()
  await expect(hint).toBeHidden()
  await ball(page, 'blue-8').click()
  await expect(hint).toBeVisible()
  await expect(hint).toContainText(/第\s*01\s*注/)
  await button(page, '查看原注').click()
  await expect(page.getByTestId('saved-ticket')).toBeFocused()
  await expect(page.getByTestId('saved-ticket')).toHaveAttribute('data-duplicate', 'true')
  await ball(page, 'blue-9').click()
  await expect(hint).toBeHidden()
  await expect(page.getByTestId('saved-ticket')).toHaveAttribute('data-duplicate', 'false')
  await button(page, '撤销选号').click()
  await expect(hint).toBeVisible()
  await button(page, '恢复选号').click()
  await expect(hint).toBeHidden()
  await persisted(page)
  await page.reload()
  await expect(saved(page)).toHaveText(ticket)
  await expect(chosen(page)).toHaveText([...ticket.slice(0, 6), '09'])
  await expect(hint).toBeHidden()
  await button(page, '加入号码单').click()
  await expect(page.getByTestId('saved-ticket').locator('.blue')).toHaveText(['08', '09'])
})

test('快照期各自保留号码单和半注，跨期复用同一收藏无需修改原注', async ({ page }) => {
  const { open } = await mockSchedule(page)
  await open(2)
  await addTicket(page)
  await button(page, '收藏第1注').click()
  await page.getByLabel('收藏名称').fill('周末组合')
  await button(page, '保存收藏').click()
  await expect(page.getByTestId('favorite-entry')).toContainText('周末组合')
  await button(page, '关闭').click()
  await button(page, '锁定').click()
  await ball(page, 'red-2').click()
  await button(page, '排除').click()
  await ball(page, 'blue-4').click()
  await persisted(page)

  await open(3)
  await expect(saved(page)).toHaveCount(0)
  await expect(chosen(page)).toHaveCount(0)
  await expect(page.getByTestId('pick-row').locator('[data-locked=true],[data-excluded=true]')).toHaveCount(0)
  await button(page, '常用号码').click()
  await button(page, '使用收藏第1组').click()
  await expect(chosen(page)).toHaveText(ticket)
  await expect(page.getByTestId('duplicate-hint')).toBeHidden()
  await button(page, '加入号码单').click()
  await expect(saved(page)).toHaveText(ticket)
  await button(page, '编辑第1注').click()
  await page.getByLabel('组合号码').fill('01 05 08 15 23 30 + 12')
  await button(page, '保存修改').click()
  await expect(page.getByTestId('ticket-entry').locator('.numbers .blue')).toHaveText('12')
  await page.reload()
  await expect(saved(page)).toHaveText([...ticket.slice(0, 6), '12'])
  await open(2)
  await expect(saved(page)).toHaveText(ticket)
  await expect(chosen(page)).toHaveText(['02'])
  await expect(ball(page, 'red-2')).toHaveAttribute('data-locked', 'true')
  await expect(ball(page, 'blue-4')).toHaveAttribute('data-excluded', 'true')
  await button(page, '常用号码').click()
  await expect(page.getByTestId('favorite-entry').locator('.numbers .ball')).toHaveText(ticket)
})

test('同一快照期两页写入冲突，采用本页草稿保留另一页新增的正式选注', async ({ page, context }) => {
  const other = await context.newPage()
  const first = await mockSchedule(page)
  const second = await mockSchedule(other)
  await Promise.all([first.open(2), second.open(2)])
  await addTicket(page)
  await ball(other, 'red-2').click()
  await expect(other.getByTestId('book-status')).toContainText('其他页面')
  await button(other, '采用本页草稿').click()
  await persisted(other)
  await page.reload()
  await expect(chosen(page)).toHaveText(['02'])
  await expect(saved(page)).toHaveText(ticket)
})

test('写前核期失败保留原注和草稿，恢复后仅确认一次，外部切期禁止移除旧注', async ({ page }) => {
  const { open, setIssue } = await mockSchedule(page)
  await open(2)
  await addTicket(page)
  await button(page, '试选第1注').click()
  await ball(page, 'blue-9').click()
  await persisted(page)
  const draft = [...ticket.slice(0, 6), '09']
  await expect(chosen(page)).toHaveText(draft)
  await page.route('**/api/v1/state', route => route.fulfill({
    status: 503, json: { request_id: randomUUID(),
      error: { code: 'SNAPSHOT_UNAVAILABLE', message: '快照暂不可用', retryable: true } },
  }), { times: 1 })
  const notice = page.getByRole('alert')
  await button(page, '加入号码单').click()
  await expect(notice).toContainText('无法核实当前期')
  await expect(saved(page)).toHaveText(ticket)
  await expect(chosen(page)).toHaveText(draft)

  await button(page, '加入号码单').click()
  await expect(notice).toBeHidden()
  await expect(saved(page)).toHaveText([...ticket, ...draft])
  await expect(chosen(page)).toHaveCount(0)
  setIssue(3)
  await button(page, '移除第1注').click()
  await expect(page.getByTestId('pick-row')).toHaveAttribute('data-code', '2025003')
  await expect(saved(page)).toHaveCount(0)
  await page.getByTestId('past-open').click()
  await expect(page.getByTestId('past-ticket').locator('.numbers .ball')).toHaveText([...ticket, ...draft])
  setIssue(2)
  await page.reload()
  await expect(saved(page)).toHaveText([...ticket, ...draft])
  await expect(chosen(page)).toHaveCount(0)
})

test('核期响应晚于编辑框关闭时，提交已确认的修改但不重开弹窗', async ({ page }) => {
  const { open } = await mockSchedule(page)
  await open(2)
  await addTicket(page)
  await button(page, '编辑第1注').click()
  await page.getByLabel('组合号码').fill('01 05 08 15 23 30 + 12')
  let resume!: () => void
  const gate = new Promise<void>(resolve => { resume = resolve })
  await page.route('**/api/v1/state', async route => {
    await gate
    await route.fallback()
  }, { times: 1 })
  const pending = page.waitForRequest('**/api/v1/state')
  try {
    await button(page, '保存修改').click()
    const request = await pending
    expect(request.method()).toBe('GET')
    expect(request.postData()).toBeNull()
    await button(page, '关闭').click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(saved(page)).toHaveText(ticket)
  } finally {
    resume()
  }
  await expect(saved(page)).toHaveText([...ticket.slice(0, 6), '12'])
  await expect(page.getByRole('dialog')).toHaveCount(0)
})
