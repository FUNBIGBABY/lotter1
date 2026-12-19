// Isolated local fixture only. The model transport is intercepted by the Python runner.
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { chromium, expect, webkit } from '@playwright/test'

const [engine, origin, ...extra] = process.argv.slice(2)
const marker = process.env.SHICAI_L05_FIXTURE
if (extra.length || !['chrome', 'webkit'].includes(engine) || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) ||
    !/^[a-f0-9]{32}$/.test(marker)) throw new Error('Run tests.check_live_questions --interpret')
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
  const errors = [], plans = [], runs = []
  context.on('weberror', () => errors.push('page error'))
  let ready = false
  await context.route('**/*', route => {
    const req = route.request()
    const url = new URL(req.url())
    const dest = url.pathname === path + 'plan' ? plans : url.pathname === path + 'suggest' ? runs : null
    if (url.origin !== origin || (req.method() !== 'GET' && !(ready && dest && req.method() === 'POST'))) {
      errors.push('unexpected request')
      return route.abort()
    }
    if (dest) dest.push(req.postDataJSON())
    return route.continue()
  })
  const chat = dialog(page, '拾彩选号助手')
  const consent = dialog(page, '确认 AI 理解条件')
  const review = dialog(page, '确认选号条件')
  const notice = chat.locator('.chat-notice')
  const field = chat.getByRole('textbox', { name: '输入选号指令' })
  const prompt = '来两注，按近18期看，红球每注三个奇数，蓝球别撞车。'
  const screenshot = 'test-results/ai13-' + engine + (mobile ? '-mobile' : '-desktop')
  const open = async text => {
    await field.fill(text)
    await button(chat, 'AI 理解条件').click()
  }
  async function confirm(text) {
    await open(text)
    await expect(consent).toContainText('最多请求 1 次')
    await expect(consent.locator('.provider-question')).toHaveText(text)
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + path + 'plan'),
      button(consent, '确认理解条件').click(),
    ])
    expect(plans.at(-1)).toEqual({ message: text, provider_consent: 'deepseek', plan_consent: true, agent_mode: 'smart' })
    return response.json()
  }

  try {
    const landing = await page.goto(origin)
    expect(await landing.headerValue('X-Shicai-Offline')).toBe(marker)
    ready = true
    await expect(page.locator('.assistant-summary')).toContainText('今日余 ¥')
    await button(page, '选号助手').click()
    await open('仅在本机，帮我选三注')
    await expect(notice).toContainText('留在本机')
    await expect(consent).not.toBeVisible()
    await open(prompt)
    await button(consent, '取消').click()
    expect(plans).toHaveLength(0)
    await expect(field).toHaveValue(prompt)
    expect((await confirm('给我搭一组，想匀一点')).status).toBe('clarify')
    await expect(notice).toContainText('未生成号码')
    expect((await confirm('一注，保证能中大奖')).error?.code).toBe('INVALID_SUGGESTION')
    await expect(notice).toContainText('未能核实')
    expect((await confirm('帮我选一注，保留红球08和17，蓝球随意')).status).toBe('ready')
    await expect(notice).toContainText('未能核实')
    await confirm(prompt)
    await expect(review.getByTestId('plan-evidence').locator('li')).toHaveCount(2)
    await expect(review).toContainText('原话「蓝球别撞车」')
    await expect(review).toContainText('已核实 18 期')
    await expect(review.getByRole('checkbox')).toHaveCount(0)
    expect(await review.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.screenshot({ path: screenshot + '-review.png' })
    await button(review, '取消').click()
    await expect(field).toHaveValue(prompt)
    expect(runs).toHaveLength(0)
    const plan = await confirm(prompt)
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + path + 'suggest'),
      button(review, '本机生成').click(),
    ])
    const { result } = await response.json()
    expect(result.solve_result.requests).toBe(0)
    expect(result.statistics.sample_size).toBe(18)
    expect(result.candidates).toHaveLength(2)
    expect(new Set(result.candidates.map(ticket => ticket.blue)).size).toBe(2)
    for (const t of result.candidates) expect(t.reds.filter(n => n % 2)).toHaveLength(3)
    const local = runs[0].suggestion
    expect(local.solve_spec).toEqual(plan.spec)
    expect(local.message).toBe('')
    for (const field of ['provider_consent', 'agent_mode', 'plan_consent', 'evidence', 'interpretation']) {
      expect(local[field]).toBeUndefined()
    }
    await expect(chat.locator('.chat-reply .ball')).toHaveCount(14)
    await expect(chat.getByTestId('solve-evidence')).toHaveCount(1)
    await button(chat, '会话历史').click()
    await button(dialog(page, '会话历史'), '继续对话第1项').click()
    await expect(chat.locator('.chat-reply .ball')).toHaveCount(14)
    await expect(chat).not.toContainText(prompt)
    expect(runs).toHaveLength(1)
    expect(plans).toHaveLength(5)
    expect(errors).toEqual([])
  } catch (error) {
    await page.screenshot({ path: screenshot + '-failure.png' })
    throw error
  } finally {
    await context.close()
  }
}

try {
  await exercise(false)
  await exercise(true)
  console.log(engine + ' AI13 isolated interpretation, guardrails, local solution, history and viewport passed')
} finally {
  await browser.close()
}
