// Isolated local fixture only. The model transport is intercepted by the Python runner.
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { chromium, expect, webkit } from '@playwright/test'

const [engine, origin, ...extra] = process.argv.slice(2)
const marker = process.env.SHICAI_L05_FIXTURE
if (extra.length || !['chrome', 'webkit'].includes(engine) || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) ||
    !/^[a-f0-9]{32}$/.test(marker)) throw new Error('Run tests.check_live_questions --plans')
const button = (root, name) => root.getByRole('button', { name, exact: true })
const dialog = (page, name) => page.getByRole('dialog', { name, exact: true })
const path = '/api/v1/me/conversations/'
const digits = n => String(n).padStart(2, '0')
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
      ((req.method() === 'POST' && url.pathname === path + 'suggest') ||
       (req.method() === 'DELETE' && url.pathname.startsWith(path)))))) {
      errors.push('unexpected request')
      return route.abort()
    }
    if (url.pathname === path + 'suggest') sent.push(req.postDataJSON().suggestion)
    return route.continue()
  })
  const tag = 'test-results/ai06-' + engine + (mobile ? '-mobile' : '-desktop')
  const chat = dialog(page, '拾彩选号助手')
  const history = dialog(page, '会话历史')
  const consent = dialog(page, '确认本次 DeepSeek 请求')
  const field = chat.getByRole('textbox', { name: '输入选号指令' })
  const review = chat.locator('.plan-review')
  const notice = chat.locator('.chat-notice')
  async function submit(text) {
    await field.fill(text)
    await button(chat, '发送指令').click()
  }
  async function ask(text) {
    await submit(text)
    const [res] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + path + 'suggest'),
      button(consent, '确认发送').click(),
    ])
    const body = await res.json()
    expect(res.status(), body.error?.code).toBe(200)
    await expect(field).toHaveValue('')
    return body.result
  }
  async function recall(text, expected) {
    const before = sent.length
    await field.fill(text)
    await expect(chat.locator('.agent-preview')).toContainText('本机回看')
    await button(chat, '发送指令').click()
    await expect(review.locator('.chat-user')).toHaveText(text)
    await expect(review.locator('.chat-reply')).toContainText(expected)
    await expect(consent).toHaveCount(0)
    expect(await chat.locator('.chat-log').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    expect(sent).toHaveLength(before)
  }
  try {
    const landing = await page.goto(origin)
    expect(await landing.headerValue('X-Shicai-Offline')).toBe(marker)
    ready = true
    await expect(page.locator('.assistant-summary')).toContainText('今日余 ¥')
    await button(page, '选号助手').click()
    const batch = await ask('根据最近20期走势推荐3注')
    expect(new Set(batch.plan.ticket_ids).size).toBe(3)
    await recall('刚才那组的第二注，原来蓝球是多少？', '蓝球 07')
    await expect(review.locator('.plan-numbers')).toHaveCount(1)
    const first = await ask('帮我随机生成一注')
    const original = first.candidate.blue
    const next = original === 9 ? 8 : 9
    const edit = await ask('把上一注的蓝球换成 ' + digits(next))
    expect(edit.plan).toEqual({ ...first.plan, revision: 2, parent_revision: 1 })
    await recall('修改之前的版本', '第 2 组 · 第 1 版')
    await expect(review.locator('.ball.blue')).toHaveText(digits(original))
    await recall('之前那组', '你想看哪一组')
    await expect(review.locator('.plan-choice')).toHaveCount(2)
    await page.screenshot({ path: tag + '-choices.png' })
    await review.locator('.plan-choice').filter({ hasText: '第 1 组' }).click()
    await expect(review.locator('.ball.blue')).toHaveText(['03', '07', '12'])
    // Looking up another group must not change the implicit target.
    const explanation = await ask('为什么这么选？')
    expect(explanation.candidate).toBeNull()
    expect(sent.at(-1).reference.plan).toEqual(edit.plan)
    await page.reload()
    await button(page, '选号助手').click()
    await button(chat, '会话历史').click()
    await button(history, '继续对话第1项').click()
    await expect(chat.locator('.chat-log .plan-version')).toHaveCount(3)
    await recall('第1组第2注', '第 1 组 · 第 1 版 · 第 2 注')
    await expect(review.locator('.ball.blue')).toHaveText('07')
    await page.screenshot({ path: tag + '-recall.png' })
    await recall('第2组初版蓝球是多少', '蓝球 ' + digits(original))
    await button(review, '以这版继续').click()
    await expect(chat.locator('.chat-quote')).toContainText('蓝球 ' + digits(original))
    const branch = await ask('把蓝球换成 ' + digits(original === 11 ? 12 : 11))
    expect(branch.plan).toEqual({ ...first.plan, revision: 3, parent_revision: 1 })
    await recall('第二组第二版的蓝球呢？', '蓝球 ' + digits(next))
    await submit('刚才我的原话是什么？')
    await expect(notice).toContainText('提问原文')
    await button(chat, '临时对话').click()
    await expect(review).toHaveCount(0)
    await submit('第1组第2注')
    await expect(notice).toContainText('没有找到')
    await button(chat, '结束临时对话').click()
    await button(chat, '会话历史').click()
    await button(history, '删除对话第1项').click()
    await button(history, '确认删除').click()
    await expect(history.getByTestId('conversation-item')).toHaveCount(0)
    await button(history, '返回聊天').click()
    await submit('第1组第2注')
    await expect(notice).toContainText('没有找到')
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
  console.log(engine + ' AI06 local plan recall, branch edits, isolation and deletion passed')
} finally {
  await browser.close()
}
