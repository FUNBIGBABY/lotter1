import { expect, test, type Page } from '@playwright/test'

const pick = (page: Page, ball: string) =>
  page.getByTestId('pick-row').locator(`button[data-ball="${ball}"]`)

// Compare actual rendered SVG endpoints with the grid, independent of the SVG viewBox.
async function checkLines(page: Page, forecast = false) {
  const id = forecast ? 'forecast-line' : 'trend-line'
  await expect(page.getByTestId(id)).toHaveCount(forecast ? 7 : 63)
  await expect.poll(() => page.evaluate(({ forecast, id }) => {
    const history = Array.from(document.querySelectorAll('[data-testid="draw-row"]'))
    const rows = forecast ? [history.at(-1)!, document.querySelector('[data-testid="pick-row"]')!] : history
    const centers = rows.map(row => Array.from(
      row.querySelectorAll('[data-hit="true"], button[data-ball][aria-pressed="true"]'),
      cell => {
        const box = cell.getBoundingClientRect()
        return { x: box.left + box.width / 2, y: box.top + box.height / 2 }
      },
    ))
    const lines = Array.from(document.querySelectorAll<SVGLineElement>(`line[data-testid="${id}"]`), line => {
      const transform = line.getScreenCTM()!
      return [
        new DOMPoint(line.x1.baseVal.value, line.y1.baseVal.value).matrixTransform(transform),
        new DOMPoint(line.x2.baseVal.value, line.y2.baseVal.value).matrixTransform(transform),
      ]
    })
    // Each ranked red and the blue must connect to the same rank in the adjacent row.
    const near = (a: DOMPoint, b: { x: number, y: number }) => Math.hypot(a.x - b.x, a.y - b.y) < 1.5
    return centers.every((row, i) => row.length === 7 && (i === 0 || row.every((end, rank) => {
      const start = centers[i - 1][rank]
      return lines.some(([a, b]) => (near(a, start) && near(b, end)) || (near(a, end) && near(b, start)))
    })))
  }, { forecast, id })).toBe(true)
}

test('全号表可读，七条线按位置连接，红蓝同号独立联动', async ({ page }) => {
  await page.goto('/')
  const history = page.getByTestId('draw-row')
  await expect(history).toHaveCount(10)
  const labels = [33, 16].flatMap(n => Array.from({ length: n }, (_, i) => String(i + 1).padStart(2, '0')))
  for (const row of await history.all()) {
    await expect(row.locator('[data-ball]')).toHaveText(labels)
    await expect(row.locator('[data-hit="true"]')).toHaveCount(7)
  }
  await expect(history.last().locator('[data-hit="true"]')).toHaveText(['01', '03', '05', '15', '21', '22', '08'])
  await expect(page.getByTestId('pick-row').locator('button[data-ball]')).toHaveText(labels)
  await checkLines(page)

  await pick(page, 'red-8').click()
  await expect(history.locator('[data-ball="red-8"][data-linked="true"]')).toHaveCount(10)
  await expect(history.locator('[data-linked="true"]')).toHaveCount(10)
  const forecast = page.getByTestId('forecast-line')
  await expect(forecast).toHaveCount(0)
  await pick(page, 'blue-8').click()
  await expect(history.locator('[data-ball="blue-8"][data-linked="true"]')).toHaveCount(10)
  await expect(forecast).toHaveCount(1)
  for (const n of [30, 5, 1, 23, 15]) await pick(page, `red-${n}`).click()
  await checkLines(page, true)
  await page.getByRole('button', { name: '清空选号' }).click()
  await expect(forecast).toHaveCount(0)
  await expect(history.locator('[data-linked="true"]')).toHaveCount(0)
  await expect(page.getByTestId('pick-row').locator('[aria-pressed="true"]')).toHaveCount(0)
})

test.describe('手机触摸', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

  test('在选号行横滑不误选，可跳红蓝区并在转屏后保持同列', async ({ page }) => {
    await page.goto('/')
    const grid = page.getByTestId('grid-scroll')
    const row = page.getByTestId('pick-row')
    const first = pick(page, 'red-1')
    await first.scrollIntoViewIfNeeded()
    await expect(first).toBeInViewport()
    await expect(pick(page, 'blue-16')).not.toBeInViewport()

    const target = pick(page, 'red-5')
    await target.scrollIntoViewIfNeeded()
    const rect = (await target.boundingBox())!
    const x = rect.x + rect.width / 2
    const y = rect.y + rect.height / 2
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
    for (let step = 1; step <= 8; step++) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x - step * 16, y }] })
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await cdp.detach()
    await expect.poll(() => grid.evaluate(el => el.scrollLeft)).toBeGreaterThan(30)
    await expect(row.locator('[aria-pressed="true"]')).toHaveCount(0)

    await page.getByRole('button', { name: '跳到蓝球', exact: true }).tap()
    await expect(pick(page, 'blue-1')).toBeInViewport()
    await pick(page, 'blue-16').tap()
    await expect(pick(page, 'blue-16')).toHaveAttribute('aria-pressed', 'true')
    await page.getByRole('button', { name: '跳到红球 01' }).tap()
    await expect(first).toBeInViewport()
    await page.setViewportSize({ width: 844, height: 390 })
    await pick(page, 'red-8').tap()
    await expect(row.locator('[aria-pressed="true"]')).toHaveCount(2)
    await expect.poll(() => page.evaluate(() => {
      const boxes = (id: string) => Array.from(
        document.querySelectorAll(`[data-testid="${id}"] [data-ball]`),
        el => el.getBoundingClientRect(),
      )
      const picks = boxes('pick-row')
      const cells = boxes('draw-row')
      const cx = (box: DOMRect) => box.left + box.width / 2
      return picks.length === 49 && picks.every(box => Math.abs(box.top - picks[0].top) < 1)
        && cells.every((cell, i) => Math.abs(cx(cell) - cx(picks[i % 49])) < 1.5)
    })).toBe(true)
  })
})

test('切换视图、缩放和范围均保留选择，截断时不跨期画虚线', async ({ page }) => {
  await page.goto('/')
  await pick(page, 'blue-8').click()
  const lines = page.getByTestId('trend-line')
  const forecast = page.getByTestId('forecast-line')
  await expect(forecast).toHaveCount(1)
  await page.getByRole('switch', { name: '同号高亮' }).click()
  await expect(page.locator('[data-linked=true]')).toHaveCount(0)
  await page.getByText('号码分布', { exact: true }).click()
  await expect(lines).toHaveCount(0)
  await expect(forecast).toHaveCount(0)
  await page.getByText('七线走势', { exact: true }).click()
  await page.getByRole('button', { name: '放大号码' }).click()
  await checkLines(page)
  await page.getByRole('button', { name: '还原号码' }).click()
  await page.getByRole('button', { name: '近 10 期' }).click()
  await page.getByRole('button', { name: '近 100 期', exact: true }).click()
  await expect(lines).toHaveCount(693)
  await expect(page.getByTestId('pick-row')).toBeInViewport()
  await page.getByRole('button', { name: '近 100 期' }).click()
  await page.getByText('自定义范围').click()
  await page.getByLabel('结束期').selectOption({ label: '2026050' })
  await page.getByText('应用范围').click()
  await expect(page.getByTestId('draw-row')).toHaveCount(8)
  await expect(lines).toHaveCount(49)
  await expect(forecast).toHaveCount(0)
  await expect(pick(page, 'blue-8')).toHaveAttribute('aria-pressed', 'true')
})

test('随机补齐、保存一注、回到图上和重复提醒', async ({ page }) => {
  await page.goto('/')
  await pick(page, 'red-8').click()
  await page.getByRole('button', { name: '随机补齐' }).click()
  await expect(pick(page, 'red-8')).toHaveAttribute('aria-pressed', 'true')
  await checkLines(page, true)
  await page.getByRole('button', { name: '加入号码单' }).click()
  await expect(page.getByTestId('forecast-line')).toHaveCount(0)
  await page.getByRole('button', { name: /本期号码单/ }).click()
  await page.getByRole('dialog').getByRole('button', { name: '试选第1注' }).click()
  await checkLines(page, true)
  await page.getByRole('button', { name: '加入号码单' }).click()
  await expect(page.getByRole('status')).toContainText('已在本期号码单')
})

test('窄屏只有走势图内部横滑，顶部和选号操作不越界', async ({ page }) => {
  await page.goto('/')
  for (const width of [320, 351, 375, 376, 390, 430, 711, 768, 1024]) {
    await page.setViewportSize({ width, height: 840 })
    await expect.poll(() => page.evaluate(() => {
      const elements = [document.documentElement, ...document.querySelectorAll('.tools, .grid-notes, .selection, .site-head')]
      return elements.every(el => el.scrollWidth <= el.clientWidth)
    })).toBe(true)
  }
})
