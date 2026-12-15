import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, test, type Page } from '@playwright/test'
import type { components } from '../src/data/api.generated'
import { expectNumberPng, observeImage } from './numberPng'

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
const nextTarget = { code: later.code, draw_date: later.draw_date, previous_code: later.previous_code, gap_before: false }
const current: Issue = {
  ...first, code: '2026144', draw_date: '2026-12-15', previous_code: later.code,
  schedule_state: 'verified', selection_from: '2026-12-13T18:00:00+08:00', cutoff_at: '2026-12-15T18:00:00+08:00',
  result_state: 'pending', version: null, reds: [], blue: null,
}
const state: Api['State'] = {
  source: 'snapshot', generation: 7, request_id: randomUUID(), server_now: '2026-12-14T09:00:00+08:00',
  current_issue: current, latest_draw: later, pending_issues: [],
  history_from: first.code, history_to: later.code, history_count: 4, replay_enabled: true,
}
const historyPath = '/api/v1/replay/2026142/history'
const revealPath = '/api/v1/replay/2026142/reveal?generation='
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

async function serve(page: Page) {
  const calls: string[] = []
  const api = { calls, generation: 7, leak: false, source: state.source, changed: false }
  await page.addInitScript(() => {
    const open = IDBFactory.prototype.open
    IDBFactory.prototype.open = function (...args) {
      if (new URLSearchParams(location.search).has('replay') && args[0] !== 'shicai-replays') {
        document.documentElement.dataset.dbRead = args[0]
      }
      return open.apply(this, args)
    }
  })
  page.on('request', req => {
    const url = new URL(req.url())
    if (/\/(api|fixtures)\//.test(url.pathname)) calls.push(req.method() + ' ' + url.pathname + url.search)
  })
  await page.route('**/api/v1/**', route => {
    const url = new URL(route.request().url())
    const meta = { request_id: randomUUID(), source: api.source, generation: api.generation }
    const replay = { ...meta, server_now: state.server_now }
    const headers = { 'Cache-Control': 'no-store' }
    if (url.pathname === '/api/v1/state') return route.fulfill({ headers, json: state })
    if (url.pathname === '/api/v1/draws') return route.fulfill({ headers, json: {
      ...meta, current_code: current.code, draws: [first, last, answer, later],
    } satisfies Api['Draws'] })
    if (url.pathname === historyPath) return route.fulfill({ headers, json: {
      ...replay, target, draws: api.leak ? [first, last, answer] : [first, last],
    } satisfies Api['ReplayHistory'] })
    if (url.pathname === '/api/v1/replay/2026143/history') return route.fulfill({ headers, json: {
      ...replay, target: api.changed ? { ...nextTarget, draw_date: '2026-12-12' } : nextTarget,
      draws: [first, last, answer],
    } satisfies Api['ReplayHistory'] })
    if (url.pathname === '/api/v1/replay/2026143/reveal') return route.fulfill({ headers, json: {
      ...replay, draw: later, next_target: null,
    } satisfies Api['ReplayReveal'] })
    if (url.pathname === '/api/v1/replay/2026142/reveal') {
      if (url.searchParams.get('generation') !== String(api.generation)) return route.fulfill({ status: 409, headers,
        json: { request_id: meta.request_id, error: { code: 'STALE_GENERATION', message: '已更新', retryable: true } } })
      return route.fulfill({ headers, json: { ...replay, draw: answer, next_target: nextTarget } satisfies Api['ReplayReveal'] })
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
  // This view was chosen after the last saved mark. The old analysis bounds
  // must not override it when the current issue is reloaded on exit.
  await button(page, '号码分布').click()
  await page.locator('.range-button').click()
  await button(page, '自定义范围').click()
  await page.getByLabel('结束期').selectOption('1')
  await button(page, '应用范围').click()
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
  await expect(rows).toHaveCount(2)
  await expect(button(page, '号码分布')).toHaveAttribute('aria-pressed', 'true')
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
  await expect(page.getByTestId('replay-save')).toContainText('已保存')
  await expect(page.locator('html')).not.toHaveAttribute('data-db-read')
  await page.reload()
  await expect(reveal).toBeEnabled()
  await expect(page.getByText('上次已揭晓')).toBeVisible()
  await expect(selected).toHaveText(ticket)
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

const url = '/?replay=' + target.code
const pick = (page: Page, ball: string) => page.getByTestId('pick-row').locator('[data-ball=' + ball + ']')
const selected = (page: Page) => page.getByTestId('pick-row').locator('[aria-pressed=true] .digit')
const saved = (page: Page) => expect(page.getByTestId('replay-save')).toContainText('已保存')

test('A13 试选规则、标记和范围分期恢复，连续回放不预取，刷新后不自动揭晓', async ({ page }) => {
  const api = await serve(page)
  await page.goto(url)
  await button(page, '锁定').click()
  await pick(page, 'red-2').click()
  await button(page, '排除').click()
  await pick(page, 'red-4').click()
  await button(page, '随机补齐').click()
  const original = await selected(page).allTextContents()
  await button(page, '标记工具').click()
  await pick(page, 'blue-16').click()
  await button(page, '完成标记').click()
  await button(page, '号码分布').click()
  await page.locator('.range-button').click()
  await button(page, '自定义范围').click()
  await page.getByLabel('起始期').selectOption('1')
  await button(page, '应用范围').click()
  await saved(page)
  await page.reload()
  await expect(selected(page)).toHaveText(original)
  await expect(pick(page, 'red-2')).toHaveAttribute('data-locked', 'true')
  await expect(pick(page, 'red-4')).toHaveAttribute('data-excluded', 'true')
  await expect(page.getByTestId('mark-circle')).toHaveCount(1)
  await expect(page.getByTestId('draw-row')).toHaveCount(1)
  await expect(button(page, '号码分布')).toHaveAttribute('aria-pressed', 'true')
  await button(page, '揭晓结果').click()
  await expect(button(page, '下一期')).toBeEnabled()
  expect(api.calls).toEqual(['GET ' + historyPath, 'GET ' + historyPath, 'POST ' + revealPath + 7])
  await button(page, '下一期').click()
  await expect(page.getByTestId('pick-row')).toHaveAttribute('data-code', later.code)
  await expect(page.getByTestId('draw-row').last()).toHaveAttribute('data-code', target.code)
  await expect(selected(page)).toHaveCount(0)
  await expect(page.getByTestId('mark-circle')).toHaveCount(0)
  await expect(page.getByTestId('replay-result')).toHaveCount(0)
  await pick(page, 'red-32').click()
  await button(page, '揭晓结果').click()
  await expect(page.getByTestId('replay-result')).toContainText('暂无可连续回放的下一期')
  await saved(page)
  await page.goto(url)
  await expect(selected(page)).toHaveText(original)
  await expect(page.getByTestId('mark-circle')).toHaveCount(1)
  await expect(page.getByTestId('replay-result')).toHaveCount(0)
  await expect(page.locator('html')).not.toHaveAttribute('data-db-read')
  const rows = await page.evaluate(() => new Promise<object[]>((resolve, reject) => {
    const request = indexedDB.open('shicai-replays')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      const all = db.transaction('replays').objectStore('replays').getAll()
      all.onsuccess = () => resolve(all.result)
      db.close()
    }
  }))
  expect(rows).toHaveLength(2)
  for (const row of rows) {
    expect(row).toMatchObject({ revealed: true, source: 'snapshot' })
    expect(Object.keys(row).sort()).toEqual(['id', 'schemaVersion', 'version', 'updatedAt', 'source', 'code',
      'date', 'draft', 'marks', 'startCode', 'endCode', 'connected', 'revealed'].sort())
  }
  page.once('dialog', dialog => dialog.accept())
  await button(page, '重新试选').click()
  await saved(page)
  await page.reload()
  await expect(button(page, '随机一注')).toBeEnabled()
  await expect(selected(page)).toHaveCount(0)
  await expect(page.getByTestId('mark-circle')).toHaveCount(0)
  await page.goto('/?replay=' + later.code)
  await expect(selected(page)).toHaveText(['32'])
})

test('下一期档案变化时拒绝展示，恢复后可重试', async ({ page }) => {
  const api = await serve(page)
  await page.goto(url)
  await button(page, '揭晓结果').click()
  api.changed = true
  await button(page, '下一期').click()
  await expect(page.getByRole('alert')).toContainText('相邻期次')
  await expect(page.getByTestId('draw-row')).toHaveCount(0)
  await expect(page.getByTestId('replay-result')).toHaveCount(0)
  api.changed = false
  await button(page, '重新读取').click()
  await expect(page.getByTestId('pick-row')).toHaveAttribute('data-code', later.code)
})

test('回放内刷新后退出仍恢复原范围，临时试选只在同一页面恢复', async ({ page }) => {
  await serve(page)
  await page.route('**/api/v1/state', route => route.fulfill({ json: { ...state, current_issue: null } }))
  await page.route('**/api/v1/draws?*', route => route.fulfill({ json: {
    source: state.source, generation: state.generation, request_id: randomUUID(),
    current_code: null, draws: [first, last, answer, later],
  } satisfies Api['Draws'] }))
  await page.goto('/?source=api')
  const trial = page.getByTestId('trial-row')
  await trial.locator('[data-ball=red-3]').click()
  await button(page, '标记工具').click()
  await trial.locator('[data-ball=blue-8]').click()
  await button(page, '完成标记').click()
  await button(page, '号码分布').click()
  await page.locator('.range-button').click()
  await button(page, '自定义范围').click()
  await page.getByLabel('起始期').selectOption('1')
  await button(page, '应用范围').click()
  for (const refresh of [false, true]) {
    await button(page, '历史回放').click()
    await page.getByLabel('目标期').selectOption(target.code)
    await button(page, '开始回放').click()
    await expect(page.getByTestId('pick-row')).toHaveAttribute('data-code', target.code)
    if (refresh) await page.reload()
    await button(page, '退出回放').click()
    await expect(trial).toBeVisible()
    await expect(trial.locator('[aria-pressed=true]')).toHaveCount(refresh ? 0 : 1)
    await expect(page.getByTestId('mark-circle')).toHaveCount(refresh ? 0 : 1)
    await expect(page.getByTestId('draw-row')).toHaveCount(3)
    await expect(button(page, '号码分布')).toHaveAttribute('aria-pressed', 'true')
  }
})

test('回放存储不可用时不假报保存，仍能试选和揭晓，离开前可取消', async ({ page }) => {
  await serve(page)
  await page.addInitScript(() => {
    Object.defineProperty(window, 'indexedDB', { value: undefined })
  })
  await page.goto(url)
  await expect(page.getByRole('alert')).toContainText('仅在本页')
  await button(page, '随机一注').click()
  await button(page, '揭晓结果').click()
  await expect(page.getByTestId('replay-result')).toBeVisible()
  await expect(page.getByTestId('replay-save')).toHaveText('更改未保存')
  page.once('dialog', dialog => dialog.dismiss())
  await button(page, '退出回放').click()
  await expect(page.getByTestId('replay-result')).toBeVisible()
})

test('回放期间跨截止，退出重新判期，旧稿保留且不带入新期', async ({ page }) => {
  await serve(page)
  await page.goto('/?source=api')
  await pick(page, 'red-7').click()
  await expect(page.getByTestId('book-status')).toContainText('已保存')
  await button(page, '历史回放').click()
  await page.getByLabel('目标期').selectOption(target.code)
  await button(page, '开始回放').click()
  await expect(page.getByTestId('pick-row')).toHaveAttribute('data-code', target.code)
  await pick(page, 'red-9').click()
  await saved(page)
  const next = { ...current, code: '2026145', draw_date: '2026-12-17', previous_code: current.code,
    selection_from: current.cutoff_at, cutoff_at: '2026-12-17T18:00:00+08:00' }
  await page.route('**/api/v1/state', route => route.fulfill({ json: {
    ...state, server_now: current.cutoff_at, current_issue: next, pending_issues: [current],
    history_to: current.code, history_count: 5,
  } }))
  await page.route('**/api/v1/draws?*', route => route.fulfill({ json: {
    source: state.source, generation: state.generation, request_id: randomUUID(),
    current_code: next.code, draws: [first, last, answer, later, current],
  } satisfies Api['Draws'] }))
  await button(page, '退出回放').click()
  await expect(page.getByTestId('pick-row')).toHaveAttribute('data-code', next.code)
  await expect(selected(page)).toHaveCount(0)
  await page.getByTestId('past-open').click()
  await expect(page.getByTestId('past-draft').locator('.ball')).toHaveText(['07'])
})

test('回放多页冲突不会覆盖先保存的试选，演示和快照的同一期也互相独立', async ({ page, context }) => {
  const other = await context.newPage()
  const api = await serve(page)
  await serve(other)
  await page.goto(url)
  await other.goto(url)
  await expect(pick(other, 'red-5')).toBeEnabled()
  await pick(page, 'red-1').click()
  await saved(page)
  await pick(other, 'red-5').click()
  await expect(other.getByRole('alert')).toContainText('其他页面')
  other.once('dialog', dialog => dialog.accept())
  await button(other, '重新加载').click()
  await expect(selected(other)).toHaveText(['01'])
  api.source = 'sample'
  await page.reload()
  await expect(page.getByText('演示数据')).toBeVisible()
  await expect(selected(page)).toHaveCount(0)
  await expect(page.locator('html')).not.toHaveAttribute('data-db-read')
})

test('A13 浏览器迟迟未返回图片时，回放预览仍可导出同一张 PNG', async ({ page }) => {
  await serve(page)
  await page.setViewportSize({ width: 375, height: 760 })
  await page.goto(url)
  await button(page, '随机一注').click()
  await button(page, '揭晓结果').click()
  await expect(page.getByTestId('replay-result')).toBeVisible()
  const late = await page.evaluateHandle(() => {
    let callback: BlobCallback
    HTMLCanvasElement.prototype.toBlob = cb => { callback = cb }
    return () => callback(null)
  })
  await button(page, '保存回放图片').click()
  const preview = page.getByTestId('export-preview')
  await expect(preview).toHaveJSProperty('naturalWidth', 1080)
  await late.evaluate(finish => finish())
  await expect(preview).toHaveAttribute('alt', /历史回放.*开奖号码.*我的试选.*命中/)
  const [file] = await Promise.all([page.waitForEvent('download'), button(page, '下载图片').click()])
  expect(file.suggestedFilename()).toBe('号码.png')
  expectNumberPng(await readFile(await file.path()), 2)
})

test('A13 揭晓前后分别保存回放 PNG，手机预览不显示未揭晓号码', async ({ page }) => {
  await serve(page)
  await page.goto(url)
  await button(page, '随机一注').click()
  await expect(selected(page)).toHaveCount(7)
  const ticket = await selected(page).allTextContents()
  const painted = await observeImage(page)
  const save = button(page, '保存回放图片')
  const [before] = await Promise.all([page.waitForEvent('download'), save.click()])
  expect(before.suggestedFilename()).toBe('号码.png')
  expectNumberPng(await readFile(await before.path()), 1)
  expect(await painted.evaluate(labels => labels.splice(0))).toEqual(ticket)
  await page.setViewportSize({ width: 320, height: 720 })
  const preview = page.getByTestId('export-preview')
  await save.click()
  await expect(page.locator('.export-controls')).toContainText('我的试选')
  await expect(preview).toHaveAttribute('alt', /历史回放.*2026142.*我的试选/)
  await expect(preview).not.toHaveAttribute('alt', /拾彩|开奖号码|命中/)
  expect(await painted.evaluate(labels => labels.splice(0))).toEqual(ticket)
  await button(page, '关闭').click()
  await button(page, '揭晓结果').click()
  await expect(page.getByTestId('replay-result')).toBeVisible()
  await save.click()
  await expect(page.locator('.export-controls')).toContainText('上排开奖，下排试选')
  await expect(preview).toHaveAttribute('alt', /历史回放.*开奖号码.*我的试选.*命中/)
  const [after] = await Promise.all([page.waitForEvent('download'), button(page, '下载图片').click()])
  expect(after.suggestedFilename()).toBe('号码.png')
  expectNumberPng(await readFile(await after.path()), 2)
  expect(await painted.jsonValue()).toEqual(['02', '04', '06', '10', '14', '33', '16', ...ticket])
  await button(page, '关闭').click()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
})
