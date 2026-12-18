// Run only with the isolated, offline fixture. Each browser uses a fresh temporary
// database, shared between its two viewports to verify draft persistence.
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { chromium, expect, webkit } from '@playwright/test'

const [engine, origin, ...extra] = process.argv.slice(2)
const marker = process.env.SHICAI_L05_FIXTURE
if (extra.length || !['chrome', 'webkit'].includes(engine) || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) ||
    !/^[a-f0-9]{32}$/.test(marker)) throw new Error('Run tests.check_live_questions --journey')

const path = '/api/v1/me/conversations/'
const button = (root, name) => root.getByRole('button', { name, exact: true })
const digits = n => String(n).padStart(2, '0')
const numbers = tickets => tickets.flatMap(t => [...t.reds, t.blue].map(digits))
const installed = existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
const browser = engine === 'webkit' ? await webkit.launch() :
  await chromium.launch({ channel: installed ? 'chrome' : undefined })

async function exercise(mobile) {
  const viewport = mobile ? { width: 360, height: 800 } : { width: 1440, height: 900 }
  const context = await browser.newContext({ viewport, hasTouch: mobile, isMobile: mobile, serviceWorkers: 'block' })
  const page = await context.newPage()
  page.setDefaultTimeout(12000)
  const errors = [], posts = [], steps = []
  let ready = false, drafts = 0
  context.on('weberror', () => errors.push('page error'))
  await context.route('**/*', route => {
    const req = route.request()
    const url = new URL(req.url())
    const local = url.origin === origin
    if (local && req.method() === 'GET') return route.continue()
    if (ready && local) {
      if (req.method() === 'PUT' && /^\/api\/v1\/me\/drafts\/\d+$/.test(url.pathname) && !drafts) {
        drafts++
        return route.continue()
      }
      if (req.method() === 'POST' && [path + 'suggest', path + 'revise'].includes(url.pathname)) {
        const data = req.postDataJSON().suggestion
        if (url.pathname === path + 'revise' ||
            (data?.solve_spec && !data.message && !data.agent_mode && !data.provider_consent)) {
          posts.push(url.pathname.slice(path.length))
          return route.continue()
        }
      }
    }
    errors.push('unexpected request')
    return route.abort()
  })

  // Check every string actually drawn on the exported image, including any
  // accidental captions or attribution, as well as the final PNG file.
  await page.addInitScript(() => {
    const draw = CanvasRenderingContext2D.prototype.fillText
    window.imageText = []
    CanvasRenderingContext2D.prototype.fillText = function (...args) {
      if (this.canvas.width === 1080) window.imageText.push(args[0])
      return draw.apply(this, args)
    }
  })
  const dialog = name => page.getByRole('dialog', { name, exact: true })
  const chat = dialog('拾彩选号助手')
  const input = chat.getByRole('textbox', { name: '输入选号指令' })
  const cards = chat.locator('.chat-reply:has(.batch-results)')
  const changes = chat.getByTestId('plan-changes')
  const row = page.getByTestId('pick-row')
  const chosen = row.locator('[data-ball][aria-pressed=true] .digit')
  const draft = mobile ? ['03', '04'] : ['03']
  const grid = page.getByTestId('grid-scroll')
  const banner = page.getByTestId('chart-spotlight')
  const type = async text => {
    await input.fill(text)
    await button(chat, '发送指令').click()
  }
  const step = async (name, action) => {
    const start = performance.now()
    const value = await action()
    steps.push({ name, elapsed_ms: Math.round(performance.now() - start) })
    return value
  }
  const confirm = async (endpoint, target) => {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + path + endpoint),
      target.click(),
    ])
    const body = await response.json()
    expect(response.status(), body.error?.code).toBe(200)
    const card = endpoint === 'revise' ? body.turn.result : body.result
    expect(card.solve_result.requests).toBe(0)
    await expect(cards.last().locator('.batch-ticket .ball')).toHaveText(numbers(card.candidates))
    return card
  }
  const differences = async (before, after) => {
    await expect(changes.locator('.plan-differences strong')).toHaveText(['第 2 注'])
    await expect(changes.locator('.plan-blue b')).toHaveText([before, after].map(digits))
    await expect(changes).toContainText('其他 4 注不变')
  }
  try {
    const landing = await page.goto(origin)
    expect(await landing.headerValue('X-Shicai-Offline')).toBe(marker)
    ready = true
    await expect(page.locator('.assistant-summary')).toContainText('今日余 ¥')
    await expect(chosen).toHaveText(draft.slice(0, -1))
    const [save] = await Promise.all([
      page.waitForResponse(r => r.url().startsWith(origin + '/api/v1/me/drafts/')),
      row.locator('[data-ball=red-' + (mobile ? 4 : 3) + ']').click(),
    ])
    expect(save.ok()).toBe(true)
    await expect(chosen).toHaveText(draft)
    const range = await grid.locator('.history-row').count()
    await button(page, '选号助手').click()

    const original = await step('solve', async () => {
      await type('给我五注，每注三奇三偶，和值95到105，任意两注最多重复两个红球，蓝球全部不同')
      const result = await confirm('suggest', button(dialog('确认选号条件'), '本机生成'))
      const tickets = result.candidates
      expect(tickets).toHaveLength(5)
      expect(new Set(tickets.map(t => t.blue)).size).toBe(5)
      for (const [i, { reds }] of tickets.entries()) {
        const sum = reds.reduce((a, n) => a + n, 0)
        expect(sum >= 95 && sum <= 105).toBe(true)
        expect(reds.filter(n => n % 2)).toHaveLength(3)
        for (const other of tickets.slice(0, i)) {
          expect(reds.filter(n => other.reds.includes(n)).length).toBeLessThanOrEqual(2)
        }
      }
      return result
    })
    const prior = original.candidates[1].blue
    const free = Array.from({ length: 16 }, (_, i) => i + 1).find(n => !original.candidates.some(t => t.blue === n))
    const edited = structuredClone(original.candidates)
    edited[1].blue = free
    const checkRevision = (result, revision, expected) => {
      expect(result.candidates).toEqual(expected)
      expect(result.plan).toMatchObject({
        set_id: original.plan.set_id, ticket_ids: original.plan.ticket_ids,
        revision, parent_revision: revision - 1,
      })
    }
    await step('revise', async () => {
      await type('只改第二注蓝球为 ' + digits(free) + '，其他别动')
      await differences(prior, free)
      expect(posts).toEqual(['suggest'])
      checkRevision(await confirm('revise', button(changes, '确认生成新版本')), 2, edited)
      await expect(cards.first().locator('.batch-ticket .ball')).toHaveText(numbers(original.candidates))
    })
    await step('highlight', async () => {
      await type('第二注蓝球在图上高亮')
      await expect(banner).toContainText('蓝球 ' + digits(free))
      await expect(grid.locator('[data-spotlight]')).toHaveCount(original.statistics.sample_size)
      await expect(grid.locator('[data-spotlight=hit]')).toHaveCount(original.statistics.blue_counts[free - 1])
      await button(banner, '返回助手').click()
      await expect(grid.locator('.history-row')).toHaveCount(range)
      await expect(chosen).toHaveText(draft)
    })
    await step('anonymous_png', async () => {
      await button(cards.last(), '存号码图').click()
      const panel = dialog('号码图片')
      await expect(panel.getByTestId('export-preview')).toBeVisible()
      const [download] = await Promise.all([page.waitForEvent('download'), button(panel, '下载图片').click()])
      expect(download.suggestedFilename()).toBe('号码.png')
      const png = await readFile(await download.path())
      expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1080, 48 + 5 * 152])
      expect(await page.evaluate(() => window.imageText)).toEqual(numbers(edited))
      await button(panel, '关闭').click()
    })
    await step('undo', async () => {
      await type('撤销')
      await differences(free, prior)
      checkRevision(await confirm('revise', button(changes, '确认生成新版本')), 3, original.candidates)
    })
    await step('compare', async () => {
      await type('再对比')
      await expect(changes).toContainText('第 2 版 与 第 3 版')
      await differences(free, prior)
      await button(changes, '收起对比').click()
    })
    const question = '第一组第二版第二注蓝球是多少'
    await step('recall', async () => {
      await type(question)
      await expect(chat.locator('.plan-review .plan-numbers')).toHaveText('蓝球 ' + digits(free))
    })
    await step('temporary_isolation', async () => {
      await button(chat, '临时对话').click()
      await expect(button(chat, '结束临时对话')).toBeVisible()
      await type(question)
      await expect(chat.locator('.chat-notice')).toContainText('没有找到')
      await expect(chat.locator('.plan-review, .batch-results')).toHaveCount(0)
      await button(chat, '结束临时对话').click()
    })
    await step('reload', async () => {
      await page.reload()
      await expect(chosen).toHaveText(draft)
      await expect(page.getByTestId('candidate-row')).toHaveCount(0)
      await button(page, '选号助手').click()
      await button(chat, '会话历史').click()
      await button(dialog('会话历史'), '继续对话第1项').click()
      await expect(cards).toHaveCount(3)
      for (const [i, picks] of [original.candidates, edited, original.candidates].entries()) {
        await expect(cards.nth(i).locator('.batch-ticket .ball')).toHaveText(numbers(picks))
      }
    })
    expect(posts).toEqual(['suggest', 'revise', 'revise'])
    expect(errors).toEqual([])
    console.log(JSON.stringify({ suite: 'AI11', engine, viewport, steps, passed: true }))
  } finally {
    await context.close()
  }
}

try {
  await exercise(false)
  await exercise(true)
} finally {
  await browser.close()
}
