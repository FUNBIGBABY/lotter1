import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { components } from '../src/data/api.generated'

type Api = components['schemas']
type Issue = Api['Issue']
const first: Issue = {
  code: '2026140', draw_date: '2026-12-06', previous_code: null, gap_before: false,
  schedule_state: 'pending', selection_from: null, cutoff_at: null,
  result_state: 'verified', version: 1, reds: [1, 3, 7, 11, 27, 31], blue: 8,
}
const last = { ...first, code: '2026141', draw_date: '2026-12-08', previous_code: first.code }
const target = { code: '2026142', draw_date: '2026-12-10', previous_code: last.code, gap_before: false }
const answer = { ...first, ...target, reds: [2, 4, 6, 10, 14, 33], blue: 16 }
const later = { ...first, code: '2026143', draw_date: '2026-12-13', previous_code: target.code }
const current: Issue = {
  ...first, code: '2026144', draw_date: '2026-12-15', previous_code: later.code,
  schedule_state: 'verified', selection_from: '2026-12-13T18:00:00+08:00', cutoff_at: '2026-12-15T18:00:00+08:00',
  result_state: 'pending', version: null, reds: [], blue: null,
}
const state: Api['State'] = {
  source: 'snapshot', generation: 7, request_id: randomUUID(), server_now: '2026-12-14T09:00:00+08:00',
  current_issue: current, latest_draw: later, pending_issues: [],
  history_from: first.code, history_to: later.code, history_count: 4,
}
const historyPath = '/api/v1/replay/2026142/history'
const revealPath = '/api/v1/replay/2026142/reveal?generation='
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

async function serve(page: Page) {
  const calls: string[] = []
  const api = { calls, generation: 7, leak: false }
  await page.addInitScript(() => {
    const open = IDBFactory.prototype.open
    IDBFactory.prototype.open = function (...args) {
      if (new URLSearchParams(location.search).has('replay')) document.documentElement.dataset.dbRead = args[0]
      return open.apply(this, args)
    }
  })
  page.on('request', req => {
    const url = new URL(req.url())
    if (/\/(api|fixtures)\//.test(url.pathname)) calls.push(req.method() + ' ' + url.pathname + url.search)
  })
  await page.route('**/api/v1/**', route => {
    const url = new URL(route.request().url())
    const meta = { request_id: randomUUID(), source: state.source, generation: api.generation }
    const replay = { ...meta, server_now: state.server_now }
    const headers = { 'Cache-Control': 'no-store' }
    if (url.pathname === '/api/v1/state') return route.fulfill({ headers, json: state })
    if (url.pathname === '/api/v1/draws') return route.fulfill({ headers, json: {
      ...meta, current_code: current.code, draws: [first, last, answer, later],
    } satisfies Api['Draws'] })
    if (url.pathname === historyPath) return route.fulfill({ headers, json: {
      ...replay, target, draws: api.leak ? [first, last, answer] : [first, last],
    } satisfies Api['ReplayHistory'] })
    if (url.pathname === '/api/v1/replay/2026142/reveal') {
      if (url.searchParams.get('generation') !== String(api.generation)) return route.fulfill({ status: 409, headers,
        json: { request_id: meta.request_id, error: { code: 'STALE_GENERATION', message: '已更新', retryable: true } } })
      return route.fulfill({ headers, json: { ...replay, draw: answer } satisfies Api['ReplayReveal'] })
    }
    return route.abort()
  })
  return api
}

test('看过开奖结果后进入回放，停止真实时钟，仅用目标期之前的记录画线和统计', async ({ page }) => {
  await page.clock.install()
  const { calls } = await serve(page)
  await page.goto('/?source=api')
  const rows = page.getByTestId('draw-row')
  const pick = page.getByTestId('pick-row')
  await expect(rows.nth(2).locator('[data-hit=true] .digit')).toHaveText(['02', '04', '06', '10', '14', '33', '16'])
  await pick.locator('[data-ball=red-2]').click()
  await expect(page.getByTestId('book-status')).toContainText('已保存')
  await button(page, '标记工具').click()
  await rows.first().locator('[data-ball=red-2]').click()
  await expect(page.locator('.mark-save')).toContainText('已保存到本机')
  await button(page, '完成标记').click()
  await button(page, '历史回放').click()
  await page.getByLabel('目标期').selectOption(target.code)
  // Simulate a transport that resolves even after the heartbeat was cancelled.
  await page.evaluate(late => {
    const fetch = window.fetch
    window.fetch = (url, init) => {
      if (url !== '/api/v1/state') return fetch(url, init)
      window.fetch = fetch
      init?.signal?.addEventListener('abort', () => { document.documentElement.dataset.cancelled = 'true' })
      return new Promise(resolve => window.addEventListener('finish-heartbeat',
        () => resolve(Response.json(late)), { once: true }))
    }
    window.dispatchEvent(new Event('online'))
  }, { ...state, generation: 8 })
  calls.length = 0
  await button(page, '开始回放').click()
  await expect(pick).toHaveAttribute('data-code', target.code)
  await expect(page.locator('html')).toHaveAttribute('data-cancelled', 'true')
  await page.evaluate(() => {
    window.dispatchEvent(new Event('finish-heartbeat'))
    window.dispatchEvent(new Event('online'))
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await page.clock.fastForward(61000)
  await expect(rows).toHaveCount(2)
  await expect(rows.last()).toHaveAttribute('data-code', last.code)
  await expect(page.getByTestId('trend-line')).toHaveCount(7)
  await expect(pick.locator('[aria-pressed=true]')).toHaveCount(0)
  await expect(page.getByTestId('mark-circle')).toHaveCount(0)
  await expect(page.locator('body')).not.toContainText(later.code)
  await expect(page.getByRole('button', { name: /开奖历史|分析记录|号码单|常用号码/ })).toHaveCount(0)
  await button(page, '号码分布').click()
  await expect(page.locator('[data-frequency=red-1]')).toHaveText('开出2次')
  await expect(page.locator('[data-frequency=blue-16]')).toHaveText('开出0次')
  await page.locator('.range-button').click()
  await button(page, '自定义范围').click()
  await expect(page.getByLabel('结束期').locator('option')).toHaveText([first.code, last.code])
  await button(page, '应用范围').click()
  await button(page, '标记工具').click()
  await rows.last().locator('[data-ball=red-3]').click()
  await expect(page.getByTestId('mark-circle')).toHaveCount(1)
  await button(page, '完成标记').click()
  await pick.locator('[data-ball=red-3]').click()
  await expect(page.getByTestId('replay-result')).toHaveCount(0)
  await expect(page.locator('html')).not.toHaveAttribute('data-db-read')
  expect(calls).toEqual(['GET ' + historyPath])
  await button(page, '退出回放').click()
  await expect(pick).toHaveAttribute('data-code', current.code)
  await expect(pick.locator('[aria-pressed=true] .digit')).toHaveText(['02'])
  await expect(page.getByTestId('mark-circle')).toHaveCount(1)
})

test('直达回放拒绝混入目标期的响应，版本变化后必须重新读取并主动揭晓，刷新不带答案', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const api = await serve(page)
  api.leak = true
  await page.goto('/?replay=' + target.code)
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(page.getByTestId('draw-row')).toHaveCount(0)
  const result = page.getByTestId('replay-result')
  const reveal = button(page, '揭晓结果')
  api.leak = false
  await button(page, '重新读取').click()
  const selected = page.getByTestId('pick-row').locator('[aria-pressed=true] .digit')
  await page.getByTestId('pick-row').locator('[data-ball=red-2]').click()
  api.generation++
  await reveal.click()
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(result).toHaveCount(0)
  await button(page, '重新读取').click()
  await expect(reveal).toBeEnabled()
  await expect(selected).toHaveText(['02'])
  const get = 'GET ' + historyPath
  const post = 'POST ' + revealPath
  expect(api.calls).toEqual([get, get, post + 7, get])
  await button(page, '随机补齐').click()
  await expect(selected).toHaveCount(7)
  const ticket = await selected.allTextContents()
  await reveal.click()
  await expect(result.locator('.numbers').first().locator('.ball')).toHaveText(['02', '04', '06', '10', '14', '33', '16'])
  await expect(result.locator('.check-entry .ball')).toHaveText(ticket)
  await expect(result.locator('.check-entry [data-hit=true].red').first()).toHaveText('02')
  await expect(page.locator('html')).not.toHaveAttribute('data-db-read')
  await page.reload()
  await expect(reveal).toBeEnabled()
  await expect(result).toHaveCount(0)
  expect(api.calls).toEqual([get, get, post + 7, get, post + 8, get])
})

test('首期没有更早记录时不虚构走势，揭晓失败后只在再次点击时重试', async ({ page }) => {
  const meta = { request_id: randomUUID(), source: state.source, generation: 7, server_now: state.server_now }
  let posts = 0
  await page.route('**/api/v1/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/v1/replay/2026140/history') return route.fulfill({ json: {
      ...meta, target: { code: first.code, draw_date: first.draw_date, previous_code: null, gap_before: false },
      draws: [],
    } satisfies Api['ReplayHistory'] })
    if (path !== '/api/v1/replay/2026140/reveal' || route.request().method() !== 'POST') return route.abort()
    if (++posts === 1) return route.fulfill({ status: 503 })
    return route.fulfill({ json: { ...meta, draw: first } satisfies Api['ReplayReveal'] })
  })
  await page.goto('/?replay=2026140')
  await expect(page.getByText(/没有更早的历史数据/)).toBeVisible()
  await expect(page.getByTestId('grid-scroll')).toHaveCount(0)
  expect(posts).toBe(0)
  await button(page, '揭晓结果').click()
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(page.getByTestId('replay-result')).toHaveCount(0)
  expect(posts).toBe(1)
  await button(page, '揭晓结果').click()
  await expect(page.getByTestId('replay-result')).toContainText(first.code)
  expect(posts).toBe(2)
})
