import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import type { components } from '../src/data/api.generated'

type Schema = components['schemas']
type Issue = Schema['Issue']
type Payload = Omit<Schema['State'], 'request_id'> | Omit<Schema['Draws'], 'request_id'> | Omit<Schema['Failure'], 'request_id'>

// Synthetic calendar. Only the first two verified draws are known neighbours.
function issue(code: string, day: string, previous: string | null, result: Issue['result_state']): Issue {
  const known = result === 'verified'
  return {
    code, draw_date: '2025-01-' + day, previous_code: previous,
    gap_before: previous === null && code !== '2025001',
    schedule_state: 'pending', selection_from: null, cutoff_at: null, result_state: result,
    version: known ? 1 : null, reds: known ? [2, 7, 12, 20, 22, 33] : [], blue: known ? 11 : null,
  }
}

const latest = issue('2025004', '09', null, 'verified')
const review = issue('2025005', '12', latest.code, 'review')
const waiting = issue('2025006', '14', review.code, 'pending')
const history = [
  issue('2025001', '02', null, 'verified'), issue('2025002', '05', '2025001', 'verified'),
  latest, review, waiting,
]
const current: Issue = {
  ...issue('2025007', '16', waiting.code, 'pending'), schedule_state: 'verified',
  selection_from: '2025-01-14T18:00:00+08:00', cutoff_at: '2025-01-16T18:00:00+08:00',
}
const version = { source: 'snapshot', generation: 42 } as const
const state = {
  ...version, server_now: '2025-01-15T06:30:00+08:00', current_issue: current,
  pending_issues: [review, waiting], latest_draw: latest,
  history_from: history[0].code, history_to: waiting.code, history_count: history.length,
}
const draws = { ...version, current_code: current.code, draws: history }

function response(body: Payload, status = 200) {
  const id = randomUUID()
  return { status, headers: { 'X-Request-ID': id, 'Cache-Control': 'no-store' }, json: { request_id: id, ...body } }
}

test('联调遇到版本冲突后重新请求状态和区间，展示新版本的开奖与试选期', async ({ page }) => {
  const queries: Record<string, string>[] = []
  let refreshed = false
  await page.route('**/api/v1/state', route => {
    refreshed = queries.length > 0
    return route.fulfill(response(refreshed ? state : { ...state, generation: 41, latest_draw: { ...latest, blue: 9 } }))
  })
  await page.route('**/api/v1/draws?*', route => {
    queries.push(Object.fromEntries(new URL(route.request().url()).searchParams))
    if (refreshed) return route.fulfill(response(draws))
    return route.fulfill(response({
      error: { code: 'STALE_GENERATION', message: '开奖数据已更新', retryable: true },
    }, 409))
  })
  await page.goto('/?source=api')
  await expect(page.getByTestId('pick-row')).toHaveAttribute('data-code', current.code)
  expect(queries).toEqual(['41', '42'].map(generation => ({
    from: state.history_from, to: state.history_to, generation,
  })))
  await expect(page.locator('.latest')).toContainText(latest.code)
  await expect(page.locator('.latest .ball').last()).toHaveText('11')
  await expect(page.locator('.draw-source')).toContainText('版本 42')
})

test('联调走势不跨缺口连线，核验中与待开奖行不显示结果或试选虚线', async ({ page }) => {
  await page.route('**/api/v1/state', route => route.fulfill(response(state)))
  await page.route('**/api/v1/draws?*', route => route.fulfill(response(draws)))
  await page.goto('/?source=api')
  const rows = page.getByTestId('draw-row')
  await expect(rows).toHaveCount(history.length)
  await expect(rows.nth(2).locator('[data-hit=true]')).toHaveCount(7)
  await expect(rows.nth(3)).toContainText('核验中')
  await expect(rows.nth(4)).toContainText('待开奖')
  await expect(rows.locator('[data-hit=true]')).toHaveCount(21)
  await expect(page.getByTestId('trend-line')).toHaveCount(7)
  const blue = page.getByTestId('pick-row').locator('[data-ball=blue-8]')
  await blue.click()
  await expect(blue).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('forecast-line')).toHaveCount(0)
})

test('接口失败不回退到离线样本，重试后无当期时只允许临时试选', async ({ page }) => {
  let unavailable = true
  await page.route('**/api/v1/state', route => route.fulfill(unavailable
    ? response({ error: { code: 'SNAPSHOT_UNAVAILABLE', message: '快照暂不可用', retryable: true } }, 503)
    : response({ ...state, current_issue: null })))
  await page.route('**/api/v1/draws?*', route => route.fulfill(response({ ...draws, current_code: null })))
  await page.goto('/?source=api')
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(page.getByTestId('pick-row')).toHaveCount(0)
  await expect(page.getByTestId('draw-row')).toHaveCount(0)
  unavailable = false
  await page.getByRole('button', { name: /重试/ }).click()
  await expect(page.locator('body')).toContainText(latest.code)
  await expect(page.getByTestId('trial-row')).toBeVisible()
  await expect(page.getByTestId('pick-row')).toHaveCount(0)
  await expect(page.locator('body')).not.toContainText('2026143')
})

test('没有任何历史时不显示空表或试选，重新读取后显示走势', async ({ page }) => {
  let empty = true
  await page.route('**/api/v1/state', route => route.fulfill(response(empty ? {
    ...state, history_count: 0, history_from: null, history_to: null,
    pending_issues: [], latest_draw: null, current_issue: null,
  } : state)))
  await page.route('**/api/v1/draws?*', route => route.fulfill(response(draws)))
  await page.goto('/?source=api')
  await expect(page.getByRole('status')).toContainText('暂无历史数据')
  await expect(page.getByTestId('grid-scroll')).toHaveCount(0)
  empty = false
  await page.getByRole('button', { name: '重新读取' }).click()
  await expect(page.getByTestId('pick-row')).toHaveAttribute('data-code', current.code)
})

test('跨过截止但版本未变时也要整组重取，连续冲突最多重试一次', async ({ page }) => {
  let reads = 0
  await page.route('**/api/v1/state', route => {
    reads++
    return route.fulfill(response(state))
  })
  await page.route('**/api/v1/draws?*', route => route.fulfill(response({ ...draws, current_code: null })))
  await page.goto('/?source=api')
  await expect(page.getByRole('alert')).toContainText('期次正在更新')
  expect(reads).toBe(2)
  await expect(page.getByTestId('pick-row')).toHaveCount(0)
})

test('历史号码不合法或核验中的号码泄出时整组拒绝展示', async ({ page }) => {
  let bad = { ...latest, reds: [1, 2, 3, 3, 4, 5] }
  await page.route('**/api/v1/state', route => route.fulfill(response(state)))
  await page.route('**/api/v1/draws?*', route => route.fulfill(response({
    ...draws, draws: history.map(d => d.code === bad.code ? bad : d),
  })))
  await page.goto('/?source=api')
  await expect(page.getByRole('alert')).toContainText('未通过校验')
  bad = { ...review, reds: latest.reds, blue: latest.blue }
  await page.getByRole('button', { name: '重试' }).click()
  await expect(page.getByRole('alert')).toContainText('未通过校验')
  await expect(page.getByTestId('draw-row')).toHaveCount(0)
})
