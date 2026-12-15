// Only the disposable L02 runner may supply the target. The provider is an offline HTTP fixture.
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { chromium, expect, webkit } from '@playwright/test'

const [engine, origin, mode] = process.argv.slice(2)
if (!['chrome', 'webkit'].includes(engine) || !['simulated', 'provider'].includes(mode) ||
    !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) || process.env.SHICAI_PERSONAL_CHECK !== origin) {
  throw new Error('Run through the isolated personal-mode fixture')
}
const provider = mode === 'provider'
const question = '你可以根据过去10期中奖走势为我生成一期吗'
const button = (root, name) => root.getByRole('button', { name, exact: true })
const dialog = (page, name) => page.getByRole('dialog', { name, exact: true })
const system = existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
await mkdir('test-results', { recursive: true })
const browser = engine === 'webkit' ? await webkit.launch() :
  await chromium.launch({ channel: system ? 'chrome' : undefined })

async function check(mobile) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 360, height: 800 } : { width: 1366, height: 900 },
    hasTouch: mobile, isMobile: mobile,
  })
  context.setDefaultTimeout(10000)
  const unexpected = [], sent = []
  context.on('weberror', () => unexpected.push('page error'))
  await context.route('**/*', route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== origin || url.pathname.startsWith('/api/v1/auth/') ||
        url.pathname.startsWith('/api/v1/assistant/')) {
      unexpected.push('unexpected destination or authentication')
      return route.abort()
    }
    if (url.pathname === '/api/v1/me/conversations/suggest') sent.push(request.postDataJSON())
    return route.continue()
  })
  const page = await context.newPage()
  const tag = 'test-results/l02-' + engine + '-' + mode + '-' + (mobile ? 'mobile' : 'desktop')
  const summary = page.locator('.assistant-summary')
  const chat = dialog(page, '拾彩选号助手')
  const consent = dialog(page, '确认本次 DeepSeek 请求')
  const field = chat.getByRole('textbox', { name: '输入选号指令' })
  const saved = page.getByTestId('saved-ticket')
  const restore = button(chat, '恢复逐次确认')
  const cards = chat.locator('.chat-reply:has(.numbers)')
  const remaining = count => provider ? '总余量 ' + (50 - (mobile ? 4 : 0) - count) + ' 次' : '每日不限次'
  async function ready() {
    await expect(button(page, '个人号码单')).toHaveAttribute('aria-pressed', 'true')
    await expect(button(page, '登录')).toHaveCount(0)
    await expect(button(page, '获取验证码')).toHaveCount(0)
    await expect(summary).toContainText('选号助手')
    await expect(summary).toContainText(remaining(0))
    await expect(button(page, '刷新个人号码单')).toBeEnabled()
  }
  async function submit() {
    await field.fill(question)
    await button(chat, '发送指令').click()
  }
  async function preview(count) {
    await submit()
    await expect(consent.locator('.provider-question')).toHaveText(question)
    await expect(consent.getByRole('checkbox')).not.toBeChecked()
    await expect(consent).toContainText('按次计费')
    expect(sent).toHaveLength(count)
  }
  async function confirm() {
    await consent.getByRole('checkbox').check()
    await button(consent, '确认发送').click()
  }
  async function received(count) {
    await expect(cards).toHaveCount(count)
    await expect(cards.last().locator('.ball')).toHaveCount(7)
    await expect(button(chat, '刷新额度')).toBeEnabled()
    await expect(chat).toContainText(remaining(count))
    await expect(consent).toHaveCount(0)
    expect(sent).toHaveLength(count)
    expect(sent.at(-1).mode).toBe('ordinary')
    if (provider) {
      await expect(restore).toBeVisible()
      expect(sent.at(-1).suggestion).toMatchObject({
        action: 'ask', message: question, provider_consent: 'deepseek', question_consent: true,
      })
    }
  }
  try {
    await page.goto(origin)
    await ready()
    // Two fresh cookie jars share only this runner's single local profile.
    const before = mobile ? 1 : 0
    await expect(saved).toHaveCount(before)
    const row = page.getByTestId('pick-row')
    const numbers = [1, 3, 6, 8, 14, 19, mobile ? 9 : 7]
    for (const [i, value] of numbers.entries()) {
      await row.locator('[data-ball=' + (i === 6 ? 'blue-' : 'red-') + value + ']').click()
    }
    await button(page, '加入个人号码单').click()
    await expect(saved).toHaveCount(before + 1)
    await expect(button(page, '刷新个人号码单')).toBeEnabled()
    await page.reload()
    await ready()
    await expect(saved).toHaveCount(before + 1)
    await expect(saved.last().locator('.ball')).toHaveText(numbers.map(n => String(n).padStart(2, '0')))
    await page.screenshot({ path: tag + '-sheet.png' })
    await button(page, '选号助手').click()
    await expect(chat).toBeVisible()
    await button(chat, '偏好记忆').click()
    const prefs = dialog(page, '偏好记忆')
    await expect(prefs.getByRole('switch', { name: '长期偏好记忆' })).toHaveAttribute('aria-checked', 'false')
    await button(prefs, '返回选号助手').click()
    if (provider) {
      await preview(0)
      await page.screenshot({ path: tag + '-consent.png' })
      await consent.getByRole('checkbox').check()
      await button(consent, '取消').click()
      await expect(field).toHaveValue(question)
      await preview(0)
      await confirm()
      await received(1)
      await button(chat, '分析当前走势').click()
      await expect(consent).toBeVisible()
      await button(consent, '取消').click()
      expect(sent).toHaveLength(1)
      await button(chat, '追问').first().click()
      await field.fill('为什么刚才选了红球03？')
      await button(chat, '发送指令').click()
      await expect(consent.locator('.provider-reference')).toBeVisible()
      await expect(consent.getByRole('checkbox')).toHaveCount(0)
      await button(consent, '取消').click()
      await button(chat, '取消引用').click()
      expect(sent).toHaveLength(1)
      await submit()
      await received(2)
      await button(chat, '恢复逐次确认').click()
      await preview(2)
      await confirm()
      await received(3)
    } else {
      await button(chat, '保留已选并补齐').click()
      await received(1)
      expect(sent[0].suggestion.provider_consent).toBeUndefined()
      await expect(restore).toHaveCount(0)
    }
    expect(await chat.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await page.screenshot({ path: tag + '-chat.png' })
    await button(chat, '新建对话').click()
    await expect(cards).toHaveCount(0)
    await expect(restore).toHaveCount(0)
    if (provider) {
      await preview(3)
      await button(consent, '取消').click()
    }
    await button(chat, '会话历史').click()
    const history = dialog(page, '会话历史')
    await expect(history.getByTestId('conversation-item')).toHaveCount(before + 1)
    await button(history, '继续对话第1项').click()
    await expect(cards).toHaveCount(provider ? 3 : 1)
    await expect(restore).toHaveCount(0)
    await expect(saved).toHaveCount(before + 1)
    expect(sent).toHaveLength(provider ? 3 : 1)
    if (provider) {
      await button(chat, '保留已选并补齐').click()
      await confirm()
      await expect(cards).toHaveCount(4)
      await expect(restore).toBeVisible()
      await expect(chat).toContainText(remaining(4))
      // A one-off preference also uses "complete", but requires its own consent.
      for (const text of ['这次保留红球08', '记住红球08']) {
        await field.fill(text)
        await button(chat, '发送指令').click()
        if (text.startsWith('记住')) await button(prefs, '仅本次').click()
        await expect(consent.locator('.provider-rules')).toContainText('08')
        await expect(consent.getByRole('checkbox')).toHaveCount(0)
        await button(consent, '取消').click()
        expect(sent).toHaveLength(4)
      }
      await expect(restore).toHaveCount(0)
    }
    expect(unexpected).toEqual([])
  } finally {
    await context.close()
  }
}

try {
  await check(false)
  await check(true)
  console.log(engine + ' OK: L02 ' + mode + ', 2 contexts, 2 picks, 2 conversations, ' +
    (provider ? 8 : 2) + ' offline suggestions, no email authentication')
} finally {
  await browser.close()
}
