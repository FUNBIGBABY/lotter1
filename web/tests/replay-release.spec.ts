import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import fixture from '../../fixtures/preview.json' with { type: 'json' }
import type { components } from '../src/data/api.generated'
import { guestSite } from './guestSite'

type Api = components['schemas']
const history = fixture.history.slice(-3).map<Api['Issue']>(row => ({
  code: row.code, previous_code: row.previousCode, draw_date: row.date, gap_before: false,
  schedule_state: 'pending', selection_from: null, cutoff_at: null,
  result_state: 'verified', version: 1, reds: row.reds, blue: row.blue,
}))
const answer = history.at(-1)!
const target = { code: answer.code, draw_date: answer.draw_date, previous_code: answer.previous_code, gap_before: false }
const current: Api['Issue'] = {
  code: fixture.next.code, previous_code: answer.code, draw_date: fixture.next.date, gap_before: false,
  schedule_state: 'verified', selection_from: '2026-12-10T18:00:00+08:00', cutoff_at: '2026-12-13T18:00:00+08:00',
  result_state: 'pending', version: null, reds: [], blue: null,
}
const replayPath = '/api/v1/replay/' + target.code

// Change only the API responses. The release commands switch real builds on the same origin.
async function serve(page: Page) {
  const api = { calls: [] as string[], source: 'snapshot' as Api['State']['source'], closed: false }
  await page.route('**/api/v1/**', route => {
    const url = new URL(route.request().url())
    api.calls.push(route.request().method() + ' ' + url.pathname)
    const meta = { request_id: randomUUID(), generation: 1, source: api.source }
    const clock = { ...meta, server_now: '2026-12-11T09:00:00+08:00' }
    if (url.pathname === '/api/v1/state') return route.fulfill({ json: {
      ...clock, current_issue: current, latest_draw: answer, pending_issues: [], replay_enabled: !api.closed,
      history_from: history[0].code, history_to: answer.code, history_count: history.length,
    } satisfies Api['State'] })
    if (url.pathname === '/api/v1/draws') return route.fulfill({ json: {
      ...meta, current_code: current.code, draws: history,
    } satisfies Api['Draws'] })
    if (api.closed) return route.fulfill({ status: 403, json: {
      request_id: meta.request_id, error: { code: 'REPLAY_DISABLED', message: '历史回放已关闭', retryable: false },
    } })
    if (url.pathname === replayPath + '/history') return route.fulfill({ json: {
      ...clock, target, draws: history.slice(0, -1),
    } satisfies Api['ReplayHistory'] })
    if (url.pathname === replayPath + '/reveal') return route.fulfill({ json: {
      ...clock, draw: answer, next_target: null,
    } satisfies Api['ReplayReveal'] })
    return route.abort()
  })
  return api
}

test('H03 同源开放、关闭和只读回退，保留真实号码单与独立回放，旧链接不泄露结果', async ({ page }, info) => {
  test.setTimeout(120_000)
  const site = await guestSite(page, info, { replay: true })
  const api = await serve(page)
  const link = site.url + '?replay=' + target.code
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const row = page.getByTestId('pick-row')
  const choose = (ball: string) => row.locator('[data-ball="' + ball + '"]').click()
  const selected = row.locator('[aria-pressed=true] .digit')
  const circles = page.getByTestId('mark-circle')
  const saved = page.getByTestId('saved-ticket')
  const marks = async (...reds: number[]) => {
    await button('标记工具').click()
    for (const red of reds) await page.getByTestId('draw-row').first().locator('[data-ball=red-' + red + ']').click()
  }
  const ticket = ['01', '05', '08', '15', '23', '30', '08']
  const live = async (draft: string[]) => {
    await expect(row).toHaveAttribute('data-code', current.code)
    await expect(saved.locator('.ball')).toHaveText(ticket)
    await expect(selected).toHaveText(draft)
    await expect(circles).toHaveCount(1)
    await expect(page.locator('body')).not.toContainText(/演示|模拟|试用|AI|登录|注册/)
  }
  await page.goto(site.url)
  await expect(row).toHaveAttribute('data-code', current.code)
  await expect(button('历史回放')).toHaveCount(0)
  for (const red of [1, 5, 8, 15, 23, 30]) await choose('red-' + red)
  await choose('blue-8')
  await button('加入号码单').click()
  await expect(saved).toHaveCount(1)
  await choose('red-31')
  await expect(page.getByTestId('book-status')).toContainText('已保存')
  await marks(7)
  await expect(page.locator('.mark-save')).toContainText('已保存到本机')
  await button('完成标记').click()

  await site.enableReplay()
  await page.reload()
  await live(['31'])
  await expect(button('历史回放')).toBeVisible()
  // The same draw generation can outlive a feature switch in either direction.
  for (const closed of [true, false]) {
    if (closed) await site.disableReplay()
    else await site.enableReplay()
    api.closed = closed
    await button('核实期次').click()
    await expect(button('历史回放')).toHaveCount(closed ? 0 : 1)
    await live(['31'])
  }
  await button('历史回放').click()
  await page.getByLabel('目标期').selectOption(target.code)
  api.calls.length = 0
  await button('开始回放').click()
  await expect(row).toHaveAttribute('data-code', target.code)
  await expect(selected).toHaveCount(0)
  await expect(circles).toHaveCount(0)
  await expect(saved).toHaveCount(0)
  await expect(page.getByRole('button', { name: /号码单|分析记录|常用号码/ })).toHaveCount(0)
  await expect(page.locator('body')).not.toContainText(/演示|模拟|AI|登录|注册/)
  await choose('red-17')
  await marks(9, 11)
  await button('完成标记').click()
  await expect(page.getByTestId('replay-save')).toContainText('已保存')
  await expect(circles).toHaveCount(2)

  // An already-open tab sees the API close before the next page load.
  await site.disableReplay()
  api.closed = true
  await button('揭晓结果').click()
  await expect(page.getByRole('alert')).toContainText('历史回放已关闭')
  await expect(button('揭晓结果')).toHaveCount(0)
  await expect(page.getByTestId('replay-result')).toHaveCount(0)
  expect(api.calls).toEqual(['GET ' + replayPath + '/history', 'POST ' + replayPath + '/reveal'])
  await button('退出回放').click()
  await live(['31'])
  await expect(button('历史回放')).toHaveCount(0)

  api.calls.length = 0
  await page.goto(link)
  await expect(page.getByRole('heading', { name: '历史回放已关闭' })).toBeVisible()
  await expect(page.getByTestId('draw-row')).toHaveCount(0)
  expect(api.calls).toEqual([])
  await page.getByRole('link', { name: '返回当期' }).click()
  await live(['31'])
  await expect(button('历史回放')).toHaveCount(0)
  await choose('red-32')
  await expect(page.getByTestId('book-status')).toContainText('已保存')

  await site.enableReplay()
  api.closed = false
  api.source = 'sample'
  api.calls.length = 0
  await page.goto(link)
  await expect(page.getByRole('alert')).toContainText('校验')
  await expect(row).toHaveCount(0)
  api.source = 'snapshot'
  await button('重新读取').click()
  await expect(selected).toHaveText(['17'])
  await expect(circles).toHaveCount(2)
  expect(api.calls).toEqual(Array(2).fill('GET ' + replayPath + '/history'))
  await button('揭晓结果').click()
  await expect(page.getByTestId('replay-result')).toContainText(target.code)
  await expect(page.getByTestId('replay-save')).toContainText('已保存')

  await site.rollback()
  api.calls.length = 0
  await page.reload()
  await expect(page.getByTestId('local-sheet')).toHaveCount(1)
  await expect(page.getByTestId('local-ticket').locator('.ball')).toHaveText(ticket)
  await expect(page.getByTestId('local-draft').locator('.ball')).toHaveText(['31', '32'])
  expect(api.calls).toEqual([])
  await site.restore()
  await button('重新连接').click()
  await live(['31', '32'])
  await expect(button('历史回放')).toHaveCount(0)
})
