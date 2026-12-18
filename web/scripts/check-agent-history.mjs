// Isolated local fixture only. The model transport is intercepted by the Python runner.
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { chromium, expect, webkit } from '@playwright/test'

const [engine, origin, ...extra] = process.argv.slice(2)
const marker = process.env.SHICAI_L05_FIXTURE
if (extra.length || !['chrome', 'webkit'].includes(engine) || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) ||
    !/^[a-f0-9]{32}$/.test(marker)) throw new Error('Run tests.check_live_questions --history')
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
  const tag = 'test-results/ai07-' + engine + (mobile ? '-mobile' : '-desktop')
  const chat = dialog(page, '拾彩选号助手')
  const history = dialog(page, '会话历史')
  const consent = dialog(page, '确认本次 DeepSeek 请求')
  const field = chat.getByRole('textbox', { name: '输入选号指令' })
  const cards = chat.getByTestId('history-evidence')
  const preview = consent.getByTestId('history-preview')
  async function submit(text) {
    await field.fill(text)
    await button(chat, '发送指令').click()
  }
  async function ask(text, metric, color, baseline = null) {
    const count = await cards.count()
    await submit(text)
    await expect(chat.locator('.agent-preview')).toContainText('确认后计费')
    await expect(preview).toBeVisible()
    await expect(preview).toContainText(metric === 'draws' ? '逐期开奖号码' : '不发送逐期')
    await expect(consent).toContainText('最多请求 2 次')
    await expect(consent.getByRole('checkbox')).toHaveCount(0)
    const [res] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + path + 'suggest'),
      button(consent, '确认发送').click(),
    ])
    const body = await res.json()
    expect(res.status(), body.error?.code).toBe(200)
    const { result } = body
    expect(result.candidate).toBeNull()
    expect(result.reference).toBeNull()
    const data = result.history_result
    expect(data.query).toMatchObject({ metric, color })
    if (baseline) expect(data.query.baseline).toEqual(baseline)
    expect(data.requests).toBe(2)
    expect(data.fallback).toBe(metric === 'repeat')
    expect(sent.at(-1).history_query).toEqual(data.query)
    expect(sent.at(-1).reference).toBeUndefined()
    await expect(cards).toHaveCount(count + 1)
    await expect(cards.last()).toContainText('DeepSeek 请求 2 次')
    await expect(chat.getByText('放到图上')).toHaveCount(0)
    await expect(field).toHaveValue('')
    expect(await chat.locator('.chat-log').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    return data
  }
  try {
    const landing = await page.goto(origin)
    expect(await landing.headerValue('X-Shicai-Offline')).toBe(marker)
    ready = true
    await expect(page.locator('.assistant-summary')).toContainText('今日余 ¥')
    await button(page, '选号助手').click()
    await submit('最近20期和之前20期比，哪些红球升温？')
    await expect(chat.getByTestId('period-comparison')).toHaveCount(1)
    await submit('那蓝球呢？')
    await expect(chat.getByTestId('period-comparison')).toHaveCount(2)
    await submit('让AI解读一下')
    await expect(preview).toContainText('蓝球')
    await button(consent, '取消').click()
    expect(sent).toHaveLength(0)
    const a = await ask('请让 DeepSeek 解读最近20期和之前20期的红球频次变化', 'frequency', 'red')
    expect(a.recent.verified).toBe(20)
    expect(a.baseline.verified).toBe(20)
    await cards.last().getByText('查看全部红球变化').click()
    await cards.last().getByText(/查看逐期开奖.*近期/).click()
    await expect(cards.last().locator('tbody tr')).toHaveCount(33)
    await expect(cards.last().locator('.ball.blue')).toHaveCount(20)
    expect(await chat.locator('.chat-log').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.reload()
    await button(page, '选号助手').click()
    await button(chat, '会话历史').click()
    await button(history, '继续对话第1项').click()
    await expect(cards).toHaveCount(1)
    await expect(chat.getByText(/请让 DeepSeek 解读/)).toHaveCount(0)
    const b = await ask('那蓝球呢？', 'frequency', 'blue', a.query.baseline)
    expect(b.recent).toEqual(a.recent)
    expect(b.baseline).toEqual(a.baseline)
    await page.screenshot({ path: tag + '-compare.png' })
    const c = await ask('请分析近20期红球08的遗漏', 'omission', 'red')
    expect(c.query.number).toBe(8)
    expect(c.baseline).toBeNull()
    await ask('请分析近10期的红球重号', 'repeat', 'red')
    await expect(cards.last()).toContainText('未能核实模型解读，仅展示本机统计')
    await expect(chat).not.toContainText('必出')
    await submit('请让AI逐期解读近6期开奖明细')
    await expect(chat.locator('.chat-notice')).toContainText('5 期')
    const d = await ask('请让AI逐期解读近3期开奖明细', 'draws', 'both')
    expect(d.recent.draws).toHaveLength(3)
    await expect(cards.last().locator('.ball.red')).toHaveCount(18)
    await expect(cards.last().locator('.ball.blue')).toHaveCount(3)
    await page.screenshot({ path: tag + '-draws.png' })
    expect(sent).toHaveLength(5)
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
  console.log(engine + ' AI07 history consent, comparison, recall, fallback and draw evidence passed')
} finally {
  await browser.close()
}
