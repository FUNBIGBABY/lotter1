import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { components } from '../src/data/api.generated'

type Schema = components['schemas']
type Issue = Schema['Issue']

function issue(code: string, day: string, previous: string | null, result: Issue['result_state'] = 'verified'): Issue {
  const known = result === 'verified'
  return {
    code, draw_date: '2025-01-' + day, previous_code: previous,
    gap_before: previous === null && code !== '2025001',
    schedule_state: 'pending', selection_from: null, cutoff_at: null, result_state: result,
    version: known ? 1 : null, reds: known ? [1, 3, 8, 15, 21, 33] : [], blue: known ? 8 : null,
  }
}

// Only 001 → 002 and 008 → 009 are adjacent verified pairs. End on a verified
// draw so a spurious forecast into the trial row cannot hide behind a pending draw.
const history = [
  issue('2025001', '02', null), issue('2025002', '05', '2025001'),
  issue('2025004', '09', null), issue('2025005', '12', '2025004', 'review'),
  issue('2025006', '14', '2025005'), issue('2025007', '16', '2025006', 'pending'),
  issue('2025008', '19', '2025007'), issue('2025009', '21', '2025008'),
]
const latest = history.at(-1)!
const current: Issue = {
  ...issue('2025010', '23', latest.code, 'pending'), schedule_state: 'verified',
  selection_from: '2025-01-21T18:00:00+08:00', cutoff_at: '2025-01-23T18:00:00+08:00',
}

async function mockHistory(page: Page, getCurrent: () => Issue | null = () => null) {
  const version = { source: 'snapshot', generation: 42 } as const
  function response(body: Omit<Schema['State'], 'request_id'> | Omit<Schema['Draws'], 'request_id'>) {
    const id = randomUUID()
    return { headers: { 'X-Request-ID': id, 'Cache-Control': 'no-store' }, json: { request_id: id, ...body } }
  }
  await page.route('**/api/v1/state', route => route.fulfill(response({
    ...version, server_now: '2025-01-22T06:30:00+08:00', current_issue: getCurrent(),
    pending_issues: history.filter(d => d.result_state !== 'verified'), latest_draw: latest,
    history_from: history[0].code, history_to: latest.code, history_count: history.length,
  })))
  await page.route('**/api/v1/draws?*', route => route.fulfill(response({
    ...version, current_code: getCurrent()?.code ?? null, draws: history,
  })))
}

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

test('无当期时历史全号表按缺口和开奖状态断线，试选可联动和切换范围，不生成预测或号码单', async ({ page }) => {
  await mockHistory(page)
  await page.goto('/?source=api')
  const rows = page.getByTestId('draw-row')
  const trial = page.getByTestId('trial-row')
  const labels = [33, 16].flatMap(n => Array.from({ length: n }, (_, i) => String(i + 1).padStart(2, '0')))
  await expect(trial.locator('button[data-ball]')).toHaveText(labels)
  await expect(page.getByTestId('pick-row')).toHaveCount(0)
  await expect(page.locator('body')).not.toContainText(current.code)
  await expect(rows).toHaveCount(history.length)
  for (const [i, draw] of history.entries()) {
    await expect(rows.nth(i).locator('[data-ball]')).toHaveText(labels)
    await expect(rows.nth(i).locator('[data-hit=true]')).toHaveCount(draw.result_state === 'verified' ? 7 : 0)
  }
  await expect(rows.nth(3)).toContainText('核验中')
  await expect(rows.nth(5)).toContainText('待开奖')
  const lines = page.getByTestId('trend-line')
  await expect(page.locator('[data-testid=trend-line].red')).toHaveCount(12)
  await expect(page.locator('[data-testid=trend-line].blue')).toHaveCount(2)

  await trial.locator('[data-ball=red-8]').tap()
  await expect(rows.locator('[data-ball=red-8][data-linked=true]')).toHaveCount(history.length)
  await expect(rows.locator('[data-ball=blue-8][data-linked=true]')).toHaveCount(0)
  for (const n of [1, 2, 3, 4, 5]) await trial.locator('[data-ball=red-' + n + ']').tap()
  await page.getByRole('button', { name: '跳到蓝球', exact: true }).tap()
  await trial.locator('[data-ball=blue-8]').tap()
  await expect(rows.locator('[data-ball=blue-8][data-linked=true]')).toHaveCount(history.length)
  await expect(trial.locator('[aria-pressed=true]')).toHaveCount(7)
  await expect(page.getByTestId('forecast-line')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /加入号码单/ })).toHaveCount(0)
  await expect(page.getByTestId('saved-ticket')).toHaveCount(0)

  await page.getByText('号码分布', { exact: true }).tap()
  await expect(lines).toHaveCount(0)
  await expect(page.locator('.distribution-note')).toContainText('已统计 6 / 8 期')
  await expect(page.locator('[data-frequency]')).toHaveCount(49)
  await expect(page.locator('[data-frequency=red-8]')).toHaveText('开出6次')
  await page.locator('.range-button').tap()
  await page.getByText('自定义范围').tap()
  await page.getByLabel('起始期').selectOption({ label: '2025005' })
  await page.getByLabel('结束期').selectOption({ label: '2025005' })
  await page.getByText('应用范围').tap()
  await expect(page.locator('.distribution-note')).toContainText('已统计 0 / 1 期')
  await expect(page.locator('[data-frequency=red-8]')).toHaveText('—')
  await page.locator('.range-button').tap()
  await page.getByRole('button', { name: '全部 8 期' }).tap()
  await expect(page.locator('[data-frequency=blue-8]')).toHaveText('开出6次')
  await expect(page.locator('[data-frequency=red-2]')).toHaveText('开出0次')
  await page.getByText('七线走势', { exact: true }).tap()
  await expect(lines).toHaveCount(14)
  await page.locator('.range-button').tap()
  await page.getByText('自定义范围').tap()
  await page.getByLabel('起始期').selectOption({ label: '2025008' })
  await page.getByText('应用范围').tap()
  await expect(rows).toHaveCount(2)
  await expect(lines).toHaveCount(7)
  await expect(rows.locator('[data-linked=true]')).toHaveCount(14)
  await expect(trial.locator('[aria-pressed=true] .digit')).toHaveText(['01', '02', '03', '04', '05', '08', '08'])
  await expect(page.getByTestId('forecast-line')).toHaveCount(0)
  await page.getByText('号码分布', { exact: true }).tap()
  await expect(page.locator('[data-frequency=red-8]')).toHaveText('开出2次')
  await page.locator('.range-button').tap()
  await page.getByRole('button', { name: '全部 8 期' }).tap()
  await expect(page.locator('[data-frequency=red-8]')).toHaveText('开出6次')
})

test('320 宽试选跳到蓝球末列，转屏与放大仍按列对齐，圈号不改变选择', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 710 })
  await mockHistory(page)
  await page.goto('/?source=api')
  const tap = (name: string) => page.getByRole('button', { name, exact: true }).tap()
  const trial = page.getByTestId('trial-row')
  const grid = page.getByTestId('grid-scroll')
  async function checkAlignment() {
    await expect.poll(() => grid.evaluate(el => {
      const row = el.querySelector('[data-testid=trial-row]')!
      const balls = Array.from(row.querySelectorAll('[data-ball]'), cell => cell.getBoundingClientRect())
      const cells = Array.from(el.querySelectorAll('[data-testid=draw-row] [data-ball]'))
      return Math.abs(el.scrollWidth - el.clientWidth - el.scrollLeft) < 2 &&
        balls.length === 49 && balls.every(b => Math.abs(b.top - balls[0].top) < 1) &&
        cells.length > 0 && cells.every((cell, i) => Math.abs(cell.getBoundingClientRect().left - balls[i % 49].left) < 1.5)
    })).toBe(true)
  }
  await tap('跳到蓝球 09')
  await expect.poll(() => trial.evaluate(row => {
    const first = row.querySelector('[data-ball=blue-9]')!.getBoundingClientRect()
    return Math.abs(first.left - row.querySelector('.fixed-col')!.getBoundingClientRect().right)
  })).toBeLessThan(2)
  await expect(trial.locator('[aria-pressed=true]')).toHaveCount(0)
  await trial.locator('[data-ball=blue-16]').tap()
  await checkAlignment()
  await page.setViewportSize({ width: 710, height: 320 })
  await checkAlignment()
  await page.setViewportSize({ width: 320, height: 710 })
  await checkAlignment()
  await tap('放大号码')
  await checkAlignment()
  await tap('标记工具')
  await page.getByTestId('draw-row').last().locator('[data-ball=blue-16]').tap()
  await expect(page.getByTestId('mark-circle')).toHaveCount(1)
  await tap('完成标记')
  await expect(trial.locator('[aria-pressed=true]')).toHaveCount(1)
  await expect(trial.locator('[data-ball=blue-16]')).toHaveAttribute('aria-pressed', 'true')
  const refresh = page.getByRole('button', { name: '重新读取' })
  page.once('dialog', dialog => dialog.dismiss())
  await refresh.tap()
  await expect(page.getByTestId('mark-circle')).toHaveCount(1)
  page.once('dialog', dialog => dialog.accept())
  await refresh.tap()
  await expect(page.getByTestId('mark-circle')).toHaveCount(0)
  await expect(trial).toBeVisible()
  await expect(trial.locator('[aria-pressed=true]')).toHaveCount(0)
})

test('暂失当期时不展示正式草稿，试选也不覆盖恢复后的草稿', async ({ page }) => {
  let active: Issue | null = current
  await mockHistory(page, () => active)
  await page.goto('/?source=api')
  const official = page.getByTestId('pick-row')
  const trial = page.getByTestId('trial-row')
  await official.locator('[data-ball=red-2]').tap()
  await expect(page.getByTestId('book-status')).toContainText('已保存')
  active = null
  await page.reload()
  await expect(trial).toBeVisible()
  await expect(official).toHaveCount(0)
  await expect(trial.locator('[aria-pressed=true]')).toHaveCount(0)
  await expect(page.locator('body')).not.toContainText(current.code)
  await trial.locator('[data-ball=red-5]').tap()
  await expect(trial.locator('[aria-pressed=true] .digit')).toHaveText(['05'])
  active = current
  await page.reload()
  await expect(official.locator('[aria-pressed=true] .digit')).toHaveText(['02'])
  await expect(trial).toHaveCount(0)
})

test('手机试选可主动收藏和撤销删除，不生成期次记录，恢复当期后可调用', async ({ page }) => {
  let active: Issue | null = null
  await mockHistory(page, () => active)
  await page.goto('/?source=api')
  const tap = (name: string) => page.getByRole('button', { name, exact: true }).tap()
  const trial = page.getByTestId('trial-row').locator('[aria-pressed=true] .digit')
  const favorite = page.getByTestId('favorite-entry')
  await tap('随机一注')
  await expect(trial).toHaveCount(7)
  const ticket = await trial.allTextContents()
  await tap('常用号码')
  await tap('收藏当前选号')
  await page.getByLabel('收藏名称').fill('周日试选')
  await tap('保存收藏')
  await expect(favorite).toContainText('周日试选')
  await tap('删除收藏第1组')
  await expect(favorite).toHaveCount(0)
  await tap('撤销删除')
  await expect(favorite.locator('.numbers .ball')).toHaveText(ticket)
  await tap('关闭')
  await expect(trial).toHaveText(ticket)
  await page.reload()
  await expect(page.getByTestId('trial-row')).toBeVisible()
  await expect(trial).toHaveCount(0)
  await page.getByTestId('trial-row').locator('[data-ball=red-3]').tap()
  await tap('常用号码')
  await tap('使用收藏第1组')
  await expect(page.getByRole('status')).toContainText('请先清空')
  await expect(trial).toHaveText(['03'])
  await tap('清空选号')
  await tap('常用号码')
  await tap('使用收藏第1组')
  await expect(trial).toHaveText(ticket)
  expect(await page.evaluate(() => new Promise<number[]>((resolve, reject) => {
    const request = indexedDB.open('shicai-api-snapshot')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      const stores = ['sheets', 'drafts', 'picks', 'favorites']
      const tx = db.transaction(stores)
      const counts = stores.map(s => tx.objectStore(s).count())
      tx.oncomplete = () => resolve(counts.map(count => count.result))
      tx.onabort = () => reject(tx.error)
      db.close()
    }
  }))).toEqual([0, 0, 0, 1])

  active = current
  await page.reload()
  const chosen = page.getByTestId('pick-row').locator('[aria-pressed=true] .digit')
  await expect(page.getByTestId('book-status')).toContainText('已保存')
  await expect(chosen).toHaveCount(0)
  await tap('常用号码')
  await tap('使用收藏第1组')
  await expect(chosen).toHaveText(ticket)
  await expect(page.getByTestId('saved-ticket')).toHaveCount(0)
})

test('无当期时两页新增收藏发生冲突，明确重载后才可修改', async ({ page, context }) => {
  const other = await context.newPage()
  const tap = (p: Page, name: string) => p.getByRole('button', { name, exact: true }).tap()
  for (const p of [page, other]) {
    await mockHistory(p)
    await p.goto('/?source=api')
    await tap(p, '随机一注')
    await tap(p, '常用号码')
    await tap(p, '收藏当前选号')
    await p.getByLabel('收藏名称').fill(p === page ? '首组' : '另一组')
  }
  await tap(page, '保存收藏')
  await expect(page.getByTestId('favorite-entry')).toContainText('首组')
  await tap(other, '保存收藏')
  await expect(other.getByText(/本机收藏已变化/)).toBeVisible()
  await expect(other.getByLabel('收藏名称')).toHaveValue('另一组')
  await expect(other.getByRole('button', { name: '保存收藏' })).toBeDisabled()
  await tap(other, '重新载入')
  await expect(other.getByTestId('favorite-entry')).toContainText('首组')
  await tap(other, '编辑收藏第1组')
  await other.getByLabel('收藏名称').fill('合用')
  await tap(other, '保存修改')
  await expect(other.getByTestId('favorite-entry')).toContainText('合用')
})
