// This fixture serves synthetic verified draws and intercepts all model traffic.
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { chromium, expect, webkit } from '@playwright/test'

const [engine, origin, ...extra] = process.argv.slice(2)
const marker = process.env.SHICAI_L05_FIXTURE
if (extra.length || !['chrome', 'webkit'].includes(engine) || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) ||
    !/^[a-f0-9]{32}$/.test(marker)) throw new Error('Run tests.check_live_questions --tools')

const button = (root, name) => root.getByRole('button', { name, exact: true })
const dialog = (page, name) => page.getByRole('dialog', { name, exact: true })
const fits = async node => expect(await node.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
const system = existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
await mkdir('test-results', { recursive: true })
const browser = engine === 'webkit' ? await webkit.launch() :
  await chromium.launch({ channel: system ? 'chrome' : undefined })
const path = '/api/v1/me/conversations/'
const questions = ['参考最近20期，给我一注，避开上期', '为什么这么选？', '解释一下这注，别换号', '帮我随机生成一注']
const tasks = ['avoid_previous', 'explain_ticket', 'explain_ticket', 'generate_ticket']

async function exercise(mobile) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 360, height: 800 } : { width: 1440, height: 900 },
    hasTouch: mobile, isMobile: mobile, serviceWorkers: 'block',
  })
  const page = await context.newPage()
  page.setDefaultTimeout(12000)
  const sent = [], errors = []
  let ready = false
  context.on('weberror', () => errors.push('page error'))
  await context.route('**/*', route => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== origin || (req.method() !== 'GET' && !(ready && req.method() === 'POST' &&
        url.pathname === path + 'suggest'))) {
      errors.push('unexpected request')
      return route.abort()
    }
    if (url.pathname === path + 'suggest') {
      const data = req.postDataJSON().suggestion
      if (data.tool_task !== tasks[sent.length] || data.message !== questions[sent.length]) {
        errors.push('unconfirmed tool request')
        return route.abort()
      }
      sent.push(data)
    }
    return route.continue()
  })
  const tag = 'test-results/ai05-' + engine + (mobile ? '-mobile' : '-desktop')
  const chat = dialog(page, '拾彩选号助手')
  const consent = dialog(page, '确认本次 DeepSeek 请求')
  const field = chat.getByRole('textbox', { name: '输入选号指令' })
  const cards = chat.locator('.chat-reply:has(.chat-answer)')
  const mode = chat.getByLabel('回答模式')
  async function submit(text) {
    await field.fill(text)
    await button(chat, '发送指令').click()
  }
  async function preview(index) {
    await submit(questions[index])
    await expect(consent.locator('.provider-tools')).toContainText(['避开上期', '只读解释', '只读解释', '生成一注'][index])
    await expect(consent).toContainText(index === 3 ? '最多请求 1 次' : '最多请求 2 次')
    await expect(consent.getByRole('checkbox')).toHaveCount(0)
    await fits(consent)
    expect(sent).toHaveLength(index)
  }
  async function confirm(index) {
    const [res] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + path + 'suggest'),
      button(consent, '确认发送').click(),
    ])
    const body = await res.json()
    expect(res.status(), body.error?.code).toBe(200)
    expect(JSON.stringify(body)).not.toContain('PRIVATE_REASONING')
    expect(body.result.tool_result).toMatchObject({
      task: tasks[index], requests: index === 3 ? 1 : 2, ticket_ref: 'A', fallback: index === 2,
    })
    await expect(cards).toHaveCount(index + 1)
    await expect(cards.last().locator('.agent-tool-result')).toContainText(index === 3 ? '模型请求 1 次' : '模型请求 2 次')
    await fits(chat.locator('.chat-log'))
    return body.result
  }
  try {
    const landing = await page.goto(origin)
    expect(await landing.headerValue('X-Shicai-Offline')).toBe(marker)
    ready = true
    await expect(page.locator('.assistant-summary')).toContainText('今日余 ¥')
    await button(page, '选号助手').click()
    await submit(questions[1])
    await expect(chat.locator('.chat-notice')).toContainText('没有可引用')
    await preview(0)
    await expect(consent).toContainText('¥0.065536')
    await page.screenshot({ path: tag + '-preview.png' })
    await button(consent, '取消').click()
    await expect(field).toHaveValue(questions[0])
    await preview(0)
    const first = await confirm(0)
    expect(first.statistics.sample_size).toBe(20)
    expect(first.tool_result.tools).toEqual(['get_previous_draw', 'generate_ticket'])
    expect(first.candidate.reds.some(n => [1, 4, 5, 10, 12, 33].includes(n))).toBe(false)
    expect(first.candidate.blue).not.toBe(4)
    const original = [...first.candidate.reds, first.candidate.blue].map(n => String(n).padStart(2, '0'))
    await expect(cards.first().locator('.numbers .ball')).toHaveText(original)
    for (const index of [1, 2]) {
      await preview(index)
      await expect(consent.locator('.provider-reference')).toBeVisible()
      const why = await confirm(index)
      expect(sent[index].reference).toEqual(first.reference)
      expect(why.candidate).toBeNull()
      await expect(cards.last().locator('.numbers .ball')).toHaveCount(0)
      await expect(cards.first().locator('.numbers .ball')).toHaveText(original)
      if (index === 2) await expect(cards.last()).toContainText('本机说明')
      await expect(cards.last()).not.toContainText('换成红球')
    }
    await page.screenshot({ path: tag + '-readonly.png' })
    await mode.selectOption('quick')
    await preview(3)
    await confirm(3)
    await button(chat, '会话历史').click()
    const [archive] = await Promise.all([
      page.waitForResponse(r => r.url().startsWith(origin + path) && r.url().includes('-') && r.request().method() === 'GET'),
      button(dialog(page, '会话历史'), '继续对话第1项').click(),
    ])
    const data = await archive.json()
    expect(data.turns.length).toBe(4)
    for (const [i, turn] of data.turns.entries()) {
      expect(turn.suggestion.tool_task).toBeUndefined()
      expect(turn.suggestion.message).toBe('')
      expect(turn.result.tool_result.task).toBe(tasks[i])
    }
    await expect(cards).toHaveCount(4)
    await expect(cards.first().locator('.numbers .ball')).toHaveText(original)
    await expect(cards.locator('.agent-tool-result')).toHaveCount(4)
    expect(sent).toHaveLength(4)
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
  console.log(engine + ' AI05 tool calls, exclusion, read-only explanations, fallback and history passed')
} finally {
  await browser.close()
}
