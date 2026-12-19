// Isolated local fixture only. The model transport is intercepted by the Python runner.
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { chromium, expect, webkit } from '@playwright/test'

const [engine, origin, ...extra] = process.argv.slice(2)
const marker = process.env.SHICAI_L05_FIXTURE
if (extra.length || !['chrome', 'webkit'].includes(engine) || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) ||
    !/^[a-f0-9]{32}$/.test(marker)) throw new Error('Run tests.check_live_questions --replies')
const button = (root, name) => root.getByRole('button', { name, exact: true })
const dialog = (page, name) => page.getByRole('dialog', { name, exact: true })
const path = '/api/v1/me/conversations/'
const installed = existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
await mkdir('test-results', { recursive: true })
const browser = engine === 'webkit' ? await webkit.launch() :
  await chromium.launch({ channel: installed ? 'chrome' : undefined })

async function exercise(mobile) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 360, height: 800 } : { width: 1440, height: 900 },
    hasTouch: mobile, isMobile: mobile, serviceWorkers: 'block',
  })
  const page = await context.newPage()
  page.setDefaultTimeout(12000)
  const errors = [], sent = []
  context.on('weberror', () => errors.push('page error'))
  let ready = false
  await context.route('**/*', route => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== origin || (req.method() !== 'GET' && !(ready &&
      req.method() === 'POST' && url.pathname === path + 'suggest'))) {
      errors.push('unexpected request')
      return route.abort()
    }
    if (url.pathname === path + 'suggest') sent.push(req.postDataJSON().suggestion)
    return route.continue()
  })
  const tag = 'test-results/ai10-' + engine + (mobile ? '-mobile' : '-desktop')
  const chat = dialog(page, '拾彩选号助手')
  const history = dialog(page, '会话历史')
  const consent = dialog(page, '确认本次 DeepSeek 请求')
  const field = chat.getByRole('textbox', { name: '输入选号指令' })
  const cards = chat.locator('.chat-reply')
  const grid = page.getByTestId('grid-scroll')
  const banner = page.getByTestId('chart-spotlight')
  const type = async text => {
    await field.fill(text)
    await button(chat, '发送指令').click()
  }
  const confirm = async (panel = consent, label = '确认发送') => {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + path + 'suggest'),
      button(panel, label).click(),
    ])
    return response.json()
  }
  const fits = async node => expect(await node.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  const preview = async (card, rows) => {
    await button(card, '存号码图').click()
    const png = dialog(page, '号码图片')
    const img = png.getByTestId('export-preview')
    await expect(img).toBeVisible()
    await expect.poll(() => img.evaluate(el => [el.naturalWidth, el.naturalHeight])).toEqual([1080, 48 + rows * 152])
    const [download] = await Promise.all([page.waitForEvent('download'), button(png, '下载图片').click()])
    expect(download.suggestedFilename()).toBe('号码.png')
    await download.saveAs(tag + '-numbers.png')
    await button(png, '关闭').click()
  }
  try {
    const landing = await page.goto(origin)
    expect(await landing.headerValue('X-Shicai-Offline')).toBe(marker)
    ready = true
    await expect(page.locator('.assistant-summary')).toContainText('今日余 ¥')
    const original = await grid.locator('.history-row').count()
    await button(page, '选号助手').click()
    await type('请根据最近20期中奖球预测最有可能的一注球，只给号码')
    await expect(consent.getByTestId('reply-contract')).toContainText('生成一注')
    const first = await confirm()
    expect(sent[0].expected_output).toBe('ticket')
    expect(first.error?.code).toBeUndefined()
    expect(first.result.candidate).toEqual({ reds: [1, 4, 5, 10, 12, 30], blue: 1 })
    const card = cards.first()
    const balls = ['01', '04', '05', '10', '12', '30', '01']
    await expect(card.locator('.ball')).toHaveText(balls)
    await expect(card.locator('.chat-answer')).toHaveCount(0)
    await fits(card)
    await page.screenshot({ path: tag + '-compact.png' })
    await preview(card, 1)
    await button(card, '查看详情').click()
    await expect(card.locator('.chat-answer')).toContainText('和值 62')
    await type('只给号码')
    await expect(card.locator('.chat-answer')).toHaveCount(0)
    await type('在图上高亮01')
    await expect(chat.locator('.chat-notice')).toContainText('蓝')
    await type('为什么选 30？在图上标出来')
    await expect(banner).toContainText('红球 30')
    await expect(banner).toContainText('已核实 20 期 · 开出 0 次')
    await expect(grid.locator('[data-spotlight=miss]')).toHaveCount(20)
    await expect(grid.locator('[data-spotlight=miss]').last()).toBeInViewport()
    await expect(grid.locator('.picker')).toHaveCount(0)
    await fits(banner)
    await page.screenshot({ path: tag + '-red.png' })
    await button(banner, '返回助手').click()
    await expect(grid.locator('.history-row')).toHaveCount(original)
    await expect(banner).toHaveCount(0)
    await field.fill('写了一半的追问')
    await button(card, '在图上查看蓝球 01').click()
    await expect(banner).toContainText('蓝球 01')
    await expect(grid.locator('[data-spotlight=hit]')).toHaveCount(2)
    await expect(grid.locator('[data-spotlight=miss]')).toHaveCount(18)
    await expect(grid.locator('[data-spotlight=hit]').last()).toBeInViewport()
    await page.screenshot({ path: tag + '-blue.png' })
    await button(banner, '清除高亮').click()
    await expect(grid.locator('.history-row')).toHaveCount(original)
    await expect(grid.locator('[data-spotlight]')).toHaveCount(0)
    await button(page, '选号助手').click()
    await expect(field).toHaveValue('写了一半的追问')
    await type('最近 10 期红球 08 出现多少次？')
    await expect(chat.locator('.trend-local')).toHaveCount(1)
    await type('在图上标出来')
    await expect(banner).toContainText('红球 08')
    await expect(banner).toContainText('已核实 10 期 · 开出 0 次')
    await button(banner, '返回助手').click()
    expect(sent).toHaveLength(1)

    await type('根据近20期给我一注双色球，考虑冷热搭配')
    const checked = await confirm()
    expect(checked.error?.code).toBeUndefined()
    expect(checked.result.explanation).toContain('原说明未通过核验')
    expect(checked.result.explanation).not.toContain('199')
    await expect(cards.last().locator('.ball')).toHaveText(balls)
    await expect(cards.last().locator('.chat-answer')).toContainText('和值 62')
    for (const [question, code, message] of [
      ['参考近10期帮我挑一注双色球，考虑冷热搭配', 'INVALID_TICKET', '号码格式'],
      ['双色球怎么玩呢', 'INVALID_EXPLANATION', '说明未通过核验'],
    ]) {
      await type(question)
      const failed = await confirm()
      expect(failed.error?.code).toBe(code)
      await expect(chat.locator('.chat-notice')).toContainText(message)
      await expect(cards).toHaveCount(2)
      await expect(chat).not.toContainText('保证中奖')
    }
    await type('给我三注，每注三奇三偶，蓝球都不同，只给号码')
    const local = await confirm(dialog(page, '确认选号条件'), '本机生成')
    expect(local.result.solve_result.requests).toBe(0)
    await expect(cards.last().locator('.ball')).toHaveCount(21)
    await preview(cards.last(), 3)
    await type('第二注蓝球在图上高亮')
    await expect(banner).toContainText('蓝球 ' + String(local.result.candidates[1].blue).padStart(2, '0'))
    await button(banner, '返回助手').click()
    await button(chat, '会话历史').click()
    await button(history, '继续对话第1项').click()
    await expect(cards).toHaveCount(3)
    await expect(cards.nth(1).locator('.chat-answer')).toContainText('原说明未通过核验')
    await button(cards.first(), '在图上查看红球 01').click()
    await expect(grid.locator('[data-spotlight=hit]')).toHaveCount(20)
    await button(banner, '返回助手').click()
    await expect(cards.first().locator('.numbers')).toBeInViewport()
    expect(sent).toHaveLength(5)
    await type('请解释红球和值和跨度的区别，不要推荐号码')
    await expect(consent.getByTestId('reply-contract')).toContainText('只回答问题')
    const mismatch = await confirm()
    expect(sent.at(-1).expected_output).toBe('analysis')
    expect(mismatch.error?.code).toBe('INVALID_TICKET')
    await expect(cards).toHaveCount(3)
    await type('禁止发送给模型，查近12期红球07开过几次')
    await expect(consent).not.toBeVisible()
    await expect(chat).toContainText('红球 07')
    expect(sent).toHaveLength(6)
    expect(errors).toEqual([])
  } catch (error) {
    await page.screenshot({ path: tag + '-failure.png' })
    throw error
  } finally {
    await context.close()
  }
}
try {
  await exercise(false)
  await exercise(true)
  console.log(engine + ' AI10 verified numbers, explanations, chart and PNG passed')
} finally {
  await browser.close()
}
