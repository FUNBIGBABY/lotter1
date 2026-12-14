import { expect, test, type Locator, type Page } from '@playwright/test'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const ball = (page: Page, issue: string, number: string) => {
  const row = issue === 'next'
    ? page.getByTestId('pick-row')
    : page.getByTestId('draw-row').filter({ hasText: issue })
  return row.locator(`[data-ball="${number}"]`)
}

// Measure rendered endpoints in the same viewport coordinates as the original cells.
async function checkAlignment(page: Page, start: Locator, end: Locator) {
  const circle = page.getByTestId('mark-circle')
  const line = page.locator('line[data-testid="mark-line"]')
  await expect(circle).toBeVisible()
  await expect(line).toBeVisible()
  const center = (locator: Locator) => locator.evaluate(el => {
    const rect = el.getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  })
  await expect.poll(async () => {
    const [source, target, ring, endpoints] = await Promise.all([
      center(start), center(end), center(circle),
      line.evaluate((el: SVGLineElement) => {
        const transform = el.getScreenCTM()!
        return [el.x1, el.x2].map((x, i) => {
          const y = i === 0 ? el.y1 : el.y2
          const point = new DOMPoint(x.baseVal.value, y.baseVal.value).matrixTransform(transform)
          return { x: point.x, y: point.y }
        })
      }),
    ])
    const near = (a: typeof source, b: typeof source) => Math.hypot(a.x - b.x, a.y - b.y) < 1.5
    return near(source, ring) && (
      (near(source, endpoints[0]) && near(target, endpoints[1])) ||
      (near(source, endpoints[1]) && near(target, endpoints[0]))
    )
  }).toBe(true)
}

test('A03 圈号、画到下一期、隐藏和擦除只改变标记，不影响选号', async ({ page }) => {
  await page.goto('/')
  const draft = ball(page, 'next', 'blue-8')
  const start = ball(page, '2026142', 'red-8')
  const end = ball(page, 'next', 'red-16')
  const circle = page.getByTestId('mark-circle')
  const line = page.getByTestId('mark-line')
  await draft.click()
  await button(page, '标记工具').click()
  await start.click()
  await button(page, '画线').click()
  await start.click()
  await end.click()
  await checkAlignment(page, start, end)
  await button(page, '隐藏标记').click()
  await expect(circle).toBeHidden()
  await expect(line).toBeHidden()
  await button(page, '显示标记').click()
  await button(page, '擦除').click()
  await end.click()
  await expect(line).toBeHidden()
  await expect(circle).toBeVisible()
  await button(page, '撤销标记').click()
  await checkAlignment(page, start, end)
  await button(page, '恢复标记').click()
  await expect(line).toBeHidden()
  await button(page, '撤销标记').click()
  await button(page, '完成标记').click()
  await checkAlignment(page, start, end)
  await expect(draft).toHaveAttribute('aria-pressed', 'true')
  await expect(end).toHaveAttribute('aria-pressed', 'false')
  await expect(page.getByTestId('forecast-line')).toHaveCount(1)
  await expect(page.getByTestId('trend-line')).toHaveCount(63)
})

test('超出统计范围暂时隐藏，恢复范围、放大和切换视图仍指向原期号码', async ({ page }) => {
  await page.goto('/')
  const start = ball(page, '2026139', 'red-8')
  const end = ball(page, '2026140', 'red-16')
  await button(page, '标记工具').click()
  await start.click()
  await button(page, '画线').click()
  await start.click()
  await end.click()
  await button(page, '完成标记').click()
  await button(page, '近 10 期').click()
  await button(page, '自定义范围').click()
  await page.getByLabel('结束期').selectOption({ label: '2026138' })
  await button(page, '应用范围').click()
  await expect(page.getByTestId('mark-circle')).toBeHidden()
  await expect(page.getByTestId('mark-line')).toBeHidden()
  await button(page, '自选 6 期').click()
  await button(page, '近 20 期').click()
  await button(page, '放大号码').click()
  await checkAlignment(page, start, end)
  await button(page, '号码分布').click()
  await expect(page.getByTestId('trend-line')).toHaveCount(0)
  await checkAlignment(page, start, end)
})

test('不同页面同时编辑时保留先提交的版本，显示本页未保存状态', async ({ page, context }) => {
  const other = await context.newPage()
  await Promise.all([page.goto('/'), other.goto('/')])
  for (const tab of [page, other]) await button(tab, '标记工具').click()
  await ball(page, '2026142', 'red-5').click()
  await expect(page.getByText('已保存到本机')).toBeVisible()
  await ball(other, '2026139', 'red-7').click()
  await expect(other.getByText('其他页面已修改，本页标记未保存')).toBeVisible()
  await page.reload()
  await expect(page.getByTestId('mark-circle')).toHaveCount(1)
  const saved = (await page.getByTestId('mark-circle').boundingBox())!
  const original = (await ball(page, '2026142', 'red-5').boundingBox())!
  expect(Math.abs(saved.y + saved.height / 2 - original.y - original.height / 2)).toBeLessThan(1.5)
})

test('存储不可用时明确提示，仍可在本页标记和选号', async ({ page }) => {
  await page.addInitScript(() => { Object.defineProperty(window, 'indexedDB', { value: undefined }) })
  await page.goto('/')
  await button(page, '标记工具').click()
  await expect(page.getByText(/本机存储不可用/)).toBeVisible()
  await ball(page, '2026142', 'red-8').click()
  await button(page, '完成标记').click()
  await ball(page, 'next', 'red-8').click()
  await expect(ball(page, 'next', 'red-8')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('mark-circle')).toHaveCount(1)
})

test('键盘撤销、恢复、取消起点和重新加载分析范围', async ({ page }) => {
  await page.goto('/')
  await button(page, '近 10 期').click()
  await button(page, '近 20 期').click()
  await button(page, '号码分布').click()
  await button(page, '标记工具').click()
  await ball(page, '2026142', 'blue-12').click()
  await page.keyboard.press('Control+z')
  await expect(page.getByTestId('mark-circle')).toHaveCount(0)
  await page.keyboard.press('Control+Shift+z')
  await expect(page.getByTestId('mark-circle')).toHaveCount(1)
  await button(page, '画线').click()
  await ball(page, 'next', 'red-1').click()
  await expect(page.getByTestId('mark-start')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('mark-start')).toHaveCount(0)
  await expect(page.getByText('已保存到本机')).toBeVisible()
  await page.reload()
  await expect(button(page, '近 20 期')).toBeVisible()
  await expect(button(page, '号码分布')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('mark-circle')).toHaveCount(1)
  await expect(page.getByTestId('mark-line')).toHaveCount(0)
})

test.describe('手机标记', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })

  test('横滑不误画，转屏后圈线对齐，刷新可找回当期分析', async ({ page, browserName }) => {
    await page.goto('/')
    await button(page, '标记工具').tap()
    const cell = ball(page, '2026139', 'red-6')
    const rect = (await cell.boundingBox())!
    const x = rect.x + rect.width / 2
    const y = rect.y + rect.height / 2
    const grid = page.getByTestId('grid-scroll')
    if (browserName === 'chromium') {
      const cdp = await page.context().newCDPSession(page)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
      for (let step = 1; step <= 6; step++) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x - 20 * step, y }] })
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await cdp.detach()
    } else {
      // WebKit has no CDP touch input. Exercise the drag guard with a
      // synthetic scroll and a trailing click that must not draw a circle.
      const touch = { pointerType: 'touch', isPrimary: true, clientX: x, clientY: y }
      await cell.dispatchEvent('pointerdown', touch)
      await cell.dispatchEvent('pointermove', { ...touch, clientX: x - 120 })
      await grid.evaluate(el => el.scrollBy(120, 0))
      await cell.dispatchEvent('pointerup', { ...touch, clientX: x - 120 })
      await cell.dispatchEvent('click', { detail: 1, clientX: x - 120, clientY: y })
    }
    await expect.poll(() => grid.evaluate(el => el.scrollLeft)).toBeGreaterThan(30)
    await button(page, '跳到红球 01').tap()
    await expect.poll(() => grid.evaluate(el => el.scrollLeft)).toBe(0)
    await expect(page.getByTestId('mark-circle')).toHaveCount(0)

    const start = ball(page, '2026139', 'red-3')
    const end = ball(page, '2026141', 'red-7')
    await start.tap()
    await button(page, '画线').tap()
    await start.tap()
    await end.tap()
    await expect(page.getByText('已保存到本机', { exact: true })).toBeAttached()
    await button(page, '完成标记').tap()
    await checkAlignment(page, start, end)
    await page.setViewportSize({ width: 844, height: 390 })
    await checkAlignment(page, start, end)
    await page.reload()
    await checkAlignment(page, start, end)
  })
})
