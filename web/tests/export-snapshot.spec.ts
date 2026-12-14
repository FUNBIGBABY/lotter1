import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { components } from '../src/data/api.generated'

type Api = components['schemas']
type Issue = Api['Issue']
const first: Issue = {
  code: '2026141', draw_date: '2026-12-08', previous_code: null, gap_before: false,
  result_state: 'verified', version: 1, reds: [3, 5, 8, 12, 21, 28], blue: 4,
  schedule_state: 'pending', selection_from: null, cutoff_at: null,
}
const closing: Issue = {
  code: '2026142', draw_date: '2026-12-10', previous_code: first.code, gap_before: false,
  result_state: 'pending', version: null, reds: [], blue: null, schedule_state: 'verified',
  selection_from: '2026-12-08T17:00:00+08:00', cutoff_at: '2026-12-10T17:00:00+08:00',
}
const next: Issue = {
  ...closing, code: '2026143', draw_date: '2026-12-13', previous_code: closing.code,
  selection_from: closing.cutoff_at, cutoff_at: '2026-12-13T17:00:00+08:00',
}
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const row = (page: Page) => page.getByTestId('pick-row')

async function snapshot(page: Page) {
  let active = closing
  let history = [first]
  let generation = 1
  const meta = () => ({ source: 'snapshot' as const, generation, request_id: randomUUID() })
  await page.route('**/api/v1/state', route => route.fulfill({ json: {
    ...meta(), current_issue: active, server_now: generation === 1 ? '2026-12-09T18:00:00+08:00' : '2026-12-11T09:00:00+08:00',
    latest_draw: history.at(-1)!, pending_issues: [], history_from: first.code, history_to: history.at(-1)!.code,
    history_count: history.length,
  } satisfies Api['State'] }))
  await page.route('**/api/v1/draws?*', route => route.fulfill({ json: {
    ...meta(), current_code: active.code, draws: history,
  } satisfies Api['Draws'] }))
  await page.goto('/?source=api')
  await expect(row(page)).toHaveAttribute('data-code', closing.code)
  return async (version: 1 | 2) => {
    generation = version + 1
    active = next
    history = [first, {
      ...closing, result_state: 'verified', version, reds: [1, 3, 5, 15, 21, 22], blue: version === 1 ? 8 : 9,
      result_checked_at: version === 1 ? '2026-12-11T08:00:00+08:00' : '2026-12-11T08:15:00+08:00',
    }]
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await expect(row(page)).toHaveAttribute('data-code', next.code)
  }
}

// Observe the actual text passed to the PNG canvas. Leave drawing and encoding intact.
function observeImage(page: Page) {
  return page.evaluateHandle(() => {
    const labels: string[] = []
    const fill = CanvasRenderingContext2D.prototype.fillText
    CanvasRenderingContext2D.prototype.fillText = function (...args) {
      labels.push(args[0])
      fill.apply(this, args)
    }
    return labels
  })
}

async function png(page: Page, trigger: Locator, code: string) {
  const [file] = await Promise.all([page.waitForEvent('download'), trigger.click()])
  expect(file.suggestedFilename()).toBe('拾彩-双色球-' + code + '.png')
  const bytes = await readFile(await file.path())
  expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
  expect(bytes.readUInt32BE(16)).toBe(1080)
  return bytes
}

test('A07 快照空单不出图，原期五注在开奖更正后仍独立导出，排除草稿、命中和新期选号', async ({ page }) => {
  const publish = await snapshot(page)
  const labels = await observeImage(page)
  const saved = page.getByTestId('saved-ticket')
  await button(page, '保存图片').click()
  await expect(page.getByText('请先加入至少一注号码')).toBeVisible()
  expect(await labels.jsonValue()).toEqual([])

  async function add(blues: number[], draft: number) {
    for (const [index, blue] of blues.entries()) {
      await row(page).locator('[data-ball=blue-' + blue + ']').click()
      await button(page, '随机补齐').click()
      await button(page, '加入号码单').click()
      await expect(saved).toHaveCount(index + 1)
    }
    await row(page).locator('[data-ball=red-' + draft + ']').click()
    await expect(page.getByTestId('book-status')).toContainText('已保存')
    return saved.evaluateAll(entries => entries.map((entry, i) => [
      String(i + 1).padStart(2, '0'), ...Array.from(entry.querySelectorAll('.ball'), ball => ball.textContent),
    ]))
  }

  async function verify(root: Page | Locator, issue: Issue, expected: Awaited<ReturnType<typeof add>>) {
    await png(page, button(root, '保存图片'), issue.code)
    const drawn = await labels.evaluate(values => values.splice(0))
    const text = drawn.join(' ')
    for (const item of [issue.code, issue.draw_date, '共 ' + expected.length + ' 注', '个人选号记录，非彩票凭证']) {
      expect(text).toContain(item)
    }
    expect(text).not.toMatch(/演示|命中|更正|开奖号码|核验/)
    expect(drawn.filter(value => /^\d{2}$/.test(value))).toEqual(expected.flat())
    return drawn
  }

  const old = await add([8, 2, 13, 1, 9], 33)
  const original = await verify(page, closing, old)
  await publish(1)
  const current = await add([16], 32)
  await page.getByTestId('past-open').click()
  const sheet = page.getByTestId('past-sheet')
  const hits = sheet.getByTestId('past-ticket').locator('.blue[data-hit=true]')
  await expect(hits).toHaveText('08')
  await publish(2)
  await expect(hits).toHaveText('09')
  await expect(sheet.getByTestId('past-draft').locator('.ball')).toHaveText('33')
  expect(await verify(sheet, closing, old)).toEqual(original)
  await button(page, '关闭').click()
  await verify(page, next, current)
  await expect(row(page).locator('[aria-pressed=true] .digit')).toHaveText('32')
})

test.describe('手机取消分享', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

  for (const source of ['快照', '演练']) {
    test(source + '号码单取消分享后可下载同一份 PNG，只有演练保留演示标记', async ({ page }) => {
      if (source === '快照') await snapshot(page)
      else await page.goto('/?source=rollover')
      await button(page, '随机一注').tap()
      await button(page, '加入号码单').tap()
      await expect(page.getByTestId('saved-ticket')).toHaveCount(1)
      const labels = await observeImage(page)
      const shared = await page.evaluateHandle(() => {
        const files: File[] = []
        Object.assign(navigator, {
          canShare: (data: ShareData) => data.files?.[0]?.type === 'image/png',
          share: async (data: ShareData) => {
            files.push(...data.files!)
            throw new DOMException('cancel', 'AbortError')
          },
        })
        return files
      })
      await button(page, '保存图片').tap()
      const dialog = page.getByRole('dialog')
      await button(dialog, '系统分享').tap()
      await expect(dialog).toContainText('已取消分享')
      await expect(dialog).not.toContainText(/已保存[到至]相册|保存成功/)
      const bytes = await png(page, button(dialog, '下载图片'), closing.code)
      expect((await labels.jsonValue()).includes('演示')).toBe(source === '演练')
      const files = await shared.evaluate(files => Promise.all(files.map(async file => ({
        name: file.name, hash: Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()))),
      }))))
      expect(files).toEqual([{ name: '拾彩-双色球-' + closing.code + '.png', hash: [...createHash('sha256').update(bytes).digest()] }])
      await expect(page.getByTestId('export-preview')).toBeVisible()
    })
  }
})
