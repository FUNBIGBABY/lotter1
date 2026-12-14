import { randomUUID } from 'node:crypto'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { components } from '../src/data/api.generated'

type Schema = components['schemas']
type Issue = Schema['Issue']
const button = (root: Locator | Page, name: string) => root.getByRole('button', { name, exact: true })
const record = (dialog: Locator, target: string) =>
  dialog.locator('[data-testid=analysis-record][data-target="' + target + '"]')

// Consecutive synthetic draws. Advancing the clock replaces the complete API window.
function january(year: number): Issue[] {
  return ['02', '05', '07', '09', '12', '14', '16'].map((day, i) => ({
    code: year + '00' + (i + 1), draw_date: year + '-01-' + day,
    previous_code: i ? year + '00' + i : null, gap_before: false,
    schedule_state: 'pending', selection_from: null, cutoff_at: null,
    result_state: 'verified', version: 1, reds: [1, 3, 8, 15, 21, 33], blue: i + 1,
  }))
}

async function mockIssues(page: Page) {
  let generation = 0
  let draws: Issue[] = []
  let current: Issue | null = null
  function response(body: Omit<Schema['State'], 'request_id'> | Omit<Schema['Draws'], 'request_id'>) {
    const id = randomUUID()
    return { headers: { 'X-Request-ID': id, 'Cache-Control': 'no-store' }, json: { request_id: id, ...body } }
  }
  await page.route('**/api/v1/state', route => route.fulfill(response({
    source: 'snapshot', generation, current_issue: current, latest_draw: draws.at(-1)!,
    server_now: draws.at(-1)!.draw_date + 'T23:00:00+08:00', pending_issues: [],
    history_count: draws.length, history_from: draws[0].code, history_to: draws.at(-1)!.code,
  })))
  await page.route('**/api/v1/draws?*', route => route.fulfill(response({
    source: 'snapshot', generation, current_code: current?.code ?? null, draws,
  })))
  return async (target: 5 | 6 | 7 | null) => {
    generation++
    const calendar = january(target ? 2025 : 2026)
    draws = calendar.slice(0, target ? target - 1 : calendar.length)
    current = target && {
      ...calendar[target - 1], schedule_state: 'verified', result_state: 'pending',
      selection_from: draws.at(-1)!.draw_date + 'T18:00:00+08:00',
      cutoff_at: calendar[target - 1].draw_date + 'T18:00:00+08:00',
      reds: [], blue: null, version: null,
    }
    await page.goto('/?source=api')
    if (current) await expect(page.getByTestId('pick-row')).toHaveAttribute('data-code', current.code)
    else await expect(page.getByTestId('trial-row')).toBeVisible()
  }
}

async function changeStart(root: Locator | Page, code: string) {
  await root.locator('.range-button').click()
  await button(root, '自定义范围').click()
  await root.getByLabel('起始期').selectOption({ label: code })
  await button(root, '应用范围').click()
}

async function saveMarks(page: Page, destination: string) {
  const source = page.locator('[data-code="2025003"] [data-ball=red-8]')
  await button(page, '标记工具').click()
  await source.click()
  await expect(page.getByText('已保存到本机', { exact: true })).toBeAttached()
  await button(page, '画线').click()
  await source.click()
  await page.getByTestId('pick-row').locator('[data-ball="' + destination + '"]').click()
  await expect(page.getByTestId('mark-line')).toHaveCount(1)
  await expect(page.getByText('已保存到本机', { exact: true })).toBeAttached()
  await button(page, '完成标记').click()
  await expect(page.getByTestId('saved-ticket')).toHaveCount(0)
}

async function openRecords(page: Page) {
  await button(page, '分析记录').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  return dialog
}

// Compare the rendered SVG and ring against both cells, including offscreen columns.
async function aligned(view: Locator, target: string, destination: string) {
  await expect(view.getByTestId('analysis-target')).toHaveAttribute('data-code', target)
  await expect(view.getByTestId('mark-circle')).toHaveCount(1)
  await expect(view.getByTestId('mark-line')).toHaveCount(1)
  await expect(view.getByTestId('mark-circle')).toHaveCSS('border-top-style', 'solid')
  await expect(view.getByTestId('mark-circle')).toHaveCSS('border-top-width', '2px')
  await expect(view.getByTestId('mark-line')).not.toHaveCSS('stroke', 'none')
  await expect.poll(() => view.evaluate((root, destination) => {
    function center(selector: string) {
      const box = root.querySelector(selector)!.getBoundingClientRect()
      return new DOMPoint(box.left + box.width / 2, box.top + box.height / 2)
    }
    const source = center('[data-code="2025003"] [data-ball=red-8]')
    const end = center('[data-testid=analysis-target] [data-ball="' + destination + '"]')
    const ring = center('[data-testid=mark-circle]')
    const line = root.querySelector<SVGLineElement>('[data-testid=mark-line]')!
    const transform = line.getScreenCTM()!
    const a = new DOMPoint(line.x1.baseVal.value, line.y1.baseVal.value).matrixTransform(transform)
    const b = new DOMPoint(line.x2.baseVal.value, line.y2.baseVal.value).matrixTransform(transform)
    const error = (p: DOMPoint, q: DOMPoint) => Math.hypot(p.x - q.x, p.y - q.y)
    return Math.max(error(source, ring), error(source, a), error(end, b))
  }, destination)).toBeLessThan(1.5)
}

test('两个目标期在同一个历史红球上画不同的线，无选注也可分别回看，当前草稿不变', async ({ page }) => {
  const select = await mockIssues(page)
  await select(5)
  await changeStart(page, '2025002')
  await button(page, '号码分布').click()
  await saveMarks(page, 'red-16')
  await select(6)
  await saveMarks(page, 'blue-16')
  await select(7)
  const draft = page.getByTestId('pick-row').locator('[data-ball=red-2]')
  await draft.click()
  await expect(page.getByTestId('book-status')).toContainText('已保存')
  const dialog = await openRecords(page)
  const view = dialog.getByTestId('analysis-view')
  await expect(dialog.getByTestId('analysis-record')).toHaveCount(2)
  await record(dialog, '2025005').click()
  await aligned(view, '2025005', 'red-16')
  const rows = view.getByTestId('draw-row')
  await expect(rows).toHaveCount(3)
  await expect(rows.first()).toHaveAttribute('data-code', '2025002')
  await expect(rows.last()).toHaveAttribute('data-code', '2025004')
  await expect(button(dialog, '号码分布')).toHaveAttribute('aria-pressed', 'true')
  const target = view.getByTestId('analysis-target')
  await expect(target.locator('[data-ball]')).toHaveCount(49)
  await expect(target.locator('button, [data-hit=true]')).toHaveCount(0)
  await expect(view.getByTestId('forecast-line')).toHaveCount(0)
  await expect(button(dialog, '标记工具')).toHaveCount(0)
  await button(dialog, '七线走势').click()
  await page.keyboard.press('Control+z')
  await aligned(view, '2025005', 'red-16')
  await button(dialog, '返回列表').click()
  await record(dialog, '2025006').click()
  await aligned(view, '2025006', 'blue-16')
  await expect(rows).toHaveCount(5)
  await expect(view.getByTestId('trend-line')).toHaveCount(28)
  await button(dialog, '返回列表').click()
  await record(dialog, '2025005').click()
  await expect(button(dialog, '号码分布')).toHaveAttribute('aria-pressed', 'true')
  await button(dialog, '关闭').click()
  await expect(draft).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('mark-circle')).toHaveCount(0)
  await page.reload()
  await expect(draft).toHaveAttribute('aria-pressed', 'true')
})

test('无当期且旧期超出接口窗口时从本机恢复原图，临时试选和临时标记不参与存档', async ({ page }) => {
  const select = await mockIssues(page)
  await select(5)
  await saveMarks(page, 'red-16')
  await select(null)
  const trial = page.getByTestId('trial-row').locator('[data-ball=red-5]')
  await trial.click()
  await button(page, '标记工具').click()
  await page.locator('[data-code="2026003"] [data-ball=red-4]').click()
  await button(page, '完成标记').click()
  const dialog = await openRecords(page)
  await expect(dialog.getByTestId('analysis-record')).toHaveCount(1)
  await record(dialog, '2025005').click()
  const view = dialog.getByTestId('analysis-view')
  await aligned(view, '2025005', 'red-16')
  await expect(view.getByTestId('draw-row')).toHaveCount(4)
  await expect(view.locator('[data-code="2025004"] [data-ball=blue-4]')).toHaveAttribute('data-hit', 'true')
  await expect(view.locator('[data-code^="2026"]')).toHaveCount(0)
  await button(dialog, '关闭').click()
  await expect(trial).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('mark-circle')).toHaveCount(1)
  await page.reload()
  await expect(trial).toHaveAttribute('aria-pressed', 'false')
  await expect(page.getByTestId('mark-circle')).toHaveCount(0)
  await expect((await openRecords(page)).getByTestId('analysis-record')).toHaveCount(1)
})

test('快照接口历史为空时仍能打开同一来源的分析，不从普通演示读取记录', async ({ page }) => {
  const select = await mockIssues(page)
  await select(5)
  await saveMarks(page, 'red-16')
  await page.goto('/')
  const dialog = await openRecords(page)
  await expect(dialog.getByText('还没有保存的分析')).toBeVisible()

  await page.route('**/api/v1/state', route => {
    const id = randomUUID()
    return route.fulfill({ headers: { 'X-Request-ID': id }, json: {
      source: 'snapshot', generation: 2, request_id: id, server_now: '2026-01-01T08:00:00+08:00',
      current_issue: null, latest_draw: null, pending_issues: [], history_count: 0, history_from: null, history_to: null,
    } })
  })
  await page.goto('/?source=api')
  await expect(page.getByRole('status')).toContainText('暂无历史数据')
  await openRecords(page)
  await record(dialog, '2025005').click()
  await aligned(dialog.getByTestId('analysis-view'), '2025005', 'red-16')
})

test.describe('手机回看', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

  test('空列表可查看示例，跳到蓝 16 后还原，示例不会写入记录', async ({ page }) => {
    await page.goto('/')
    const dialog = await openRecords(page)
    await button(dialog, '查看示例').tap()
    await expect(dialog.getByTestId('analysis-view')).toBeVisible()
    await dialog.locator('summary').tap()
    await dialog.locator('.archive-point.blue').tap()
    const blue = dialog.getByTestId('analysis-target').locator('[data-ball=blue-16]')
    await expect(blue).toBeInViewport()
    await expect(blue).toBeFocused()
    await button(dialog, '恢复原图').tap()
    await expect(blue).not.toBeInViewport()
    await button(dialog, '返回列表').tap()
    await expect(dialog.getByText('还没有保存的分析')).toBeVisible()
    await button(dialog, '关闭').tap()
    await expect(page.getByTestId('mark-circle')).toHaveCount(0)
    await expect((await openRecords(page)).getByTestId('analysis-record')).toHaveCount(0)
  })

  test('标记原图中切换范围、横竖屏、放大和隐藏不改变红蓝端点', async ({ page }) => {
    const select = await mockIssues(page)
    await select(5)
    await saveMarks(page, 'blue-16')
    await select(6)
    const dialog = await openRecords(page)
    await record(dialog, '2025005').tap()
    const view = dialog.getByTestId('analysis-view')
    await aligned(view, '2025005', 'blue-16')
    await changeStart(dialog, '2025004')
    await expect(view.getByTestId('draw-row')).toHaveCount(1)
    await expect(view.getByTestId('mark-line')).toBeHidden()
    await expect(view.getByTestId('mark-circle')).toBeHidden()
    await dialog.locator('summary').tap()
    await dialog.locator('.archive-point.blue').tap()
    await aligned(view, '2025005', 'blue-16')
    await expect(view.getByTestId('analysis-target').locator('[data-ball=blue-16]')).toBeInViewport()
    await button(dialog, '恢复原图').tap()
    await aligned(view, '2025005', 'blue-16')
    await button(dialog, '放大号码').tap()
    await page.setViewportSize({ width: 844, height: 390 })
    await aligned(view, '2025005', 'blue-16')
    await page.setViewportSize({ width: 320, height: 710 })
    await aligned(view, '2025005', 'blue-16')
    await button(dialog, '隐藏标记').tap()
    await expect(view.getByTestId('mark-circle')).toBeHidden()
    await button(dialog, '显示标记').tap()
    await aligned(view, '2025005', 'blue-16')
    await button(dialog, '关闭').tap()
    await expect(page.getByTestId('pick-row').locator('[aria-pressed=true]')).toHaveCount(0)
  })
})

test('旧记录缺少历史时展示原端点，损坏的单条记录不阻塞其他期', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('book-status')).toHaveText('自动保存至本机')
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const request = indexedDB.open('shicai-demo')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      const tx = db.transaction(['analyses', 'marks'], 'readwrite')
      for (const target of ['2024003', '2024004']) {
        const stamp = { target, version: 1, updatedAt: Date.now(), schemaVersion: 1 }
        tx.objectStore('analyses').put({ ...stamp, startCode: '2024001', endCode: '2024002', connected: true, count: 1 })
        if (target === '2024003') tx.objectStore('marks').put({ ...stamp, position: 0, mark: {
          id: 'old-circle', kind: 'circle', a: { code: '2024002', color: 'red', n: 8 },
        } })
      }
      tx.oncomplete = () => { db.close(); resolve() }
      tx.onabort = () => { db.close(); reject(tx.error) }
    }
  }))
  const dialog = await openRecords(page)
  await record(dialog, '2024004').click()
  await expect(dialog.getByRole('alert')).toContainText('读取失败')
  await button(dialog, '返回列表').click()
  await record(dialog, '2024003').click()
  await expect(dialog.getByText(/原范围的历史数据已不可用/)).toBeVisible()
  await expect(dialog.getByTestId('draw-row')).toHaveCount(0)
  await expect(dialog.locator('.archive-point')).toContainText('2024002红 08')
  await expect(dialog.locator('.archive-point')).toBeDisabled()
})

test('弹窗内的快捷键不改变画线起点，擦空后该期从列表消失', async ({ page }) => {
  await page.goto('/')
  await button(page, '标记工具').click()
  const cell = page.locator('[data-code="2026142"] [data-ball=red-8]')
  await cell.click()
  await expect(page.getByText('已保存到本机', { exact: true })).toBeVisible()
  await button(page, '画线').click()
  await cell.click()
  const dialog = await openRecords(page)
  await record(dialog, '2026143').click()
  await dialog.locator('.range-button').click()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('.range-panel')).toHaveCount(0)
  await page.keyboard.press('Control+z')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(page.getByTestId('mark-start')).toHaveCount(1)
  await expect(page.getByTestId('mark-circle')).toHaveCount(1)
  await button(page, '圈号').click()
  await cell.click()
  await expect(page.getByTestId('mark-circle')).toHaveCount(0)
  await expect(page.getByText('已保存到本机', { exact: true })).toBeVisible()
  await openRecords(page)
  await expect(dialog.getByText('还没有保存的分析')).toBeVisible()
})
