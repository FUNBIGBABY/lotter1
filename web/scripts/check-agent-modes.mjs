// Run only from tests.check_live_questions --agent with a mock provider.
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { chromium, expect, webkit } from '@playwright/test'

const [engine, origin, ...extra] = process.argv.slice(2)
const marker = process.env.SHICAI_L05_FIXTURE
if (extra.length || !['chrome', 'webkit'].includes(engine) || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) ||
    !/^[a-f0-9]{32}$/.test(marker)) throw new Error('Run tests.check_live_questions --agent')

const button = (root, name) => root.getByRole('button', { name, exact: true })
const fits = async node => expect(await node.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
const system = existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
await mkdir('test-results', { recursive: true })
const browser = engine === 'webkit' ? await webkit.launch() :
  await chromium.launch({ channel: system ? 'chrome' : undefined })
const path = '/api/v1/me/conversations/'
const long = '说明双色球的基本玩法。'.repeat(120)
const pick = '请根据最近20期中奖球预测最有可能的一注球'
const stop = '双色球的奖级是怎么划分的？'

async function check(mobile) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 360, height: 800 } : { width: 1440, height: 900 },
    hasTouch: mobile, isMobile: mobile, serviceWorkers: 'block',
  })
  const page = await context.newPage()
  page.setDefaultTimeout(12000)
  const sent = [], errors = [], quotas = []
  let verified = false, key
  context.on('weberror', () => errors.push('page error'))
  await context.route('**/*', route => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== origin || (req.method() !== 'GET' && !(verified && req.method() === 'POST' &&
        [path + 'suggest', path + 'stop'].includes(url.pathname)))) {
      errors.push('unexpected request')
      return route.abort()
    }
    if (url.pathname === path + 'suggest') {
      const input = req.postDataJSON().suggestion
      if (input.message !== [long, pick, stop][sent.length] ||
          input.agent_mode !== ['deep', 'quick', 'smart'][sent.length]) {
        errors.push('unconfirmed mode or text')
        return route.abort()
      }
      sent.push(input.agent_mode)
      key = req.headers()['idempotency-key']
    }
    if (url.pathname === path + 'stop' && (!key || req.headers()['idempotency-key'] !== key || req.postData())) {
      errors.push('incorrect stop scope')
      return route.abort()
    }
    return route.continue()
  })
  page.on('response', async res => {
    if (res.url() === origin + path + 'quota' && res.ok()) {
      const body = await res.json().catch(() => null)
      if (body) quotas.push(body.spending)
    }
  })
  const tag = 'test-results/ai04-' + engine + (mobile ? '-mobile' : '-desktop')
  const chat = page.getByRole('dialog', { name: '拾彩选号助手' })
  const consent = page.getByRole('dialog', { name: '确认本次 DeepSeek 请求' })
  const details = page.getByRole('dialog', { name: 'DeepSeek 预算详情' })
  const field = chat.getByRole('textbox', { name: '输入选号指令' })
  const select = chat.getByLabel('回答模式')
  const cards = chat.locator('.chat-reply:has(.chat-answer)')
  const offset = mobile ? 3 : 0
  async function preview(text, amount) {
    await field.fill(text)
    await button(chat, '发送指令').click()
    await expect(consent).toContainText('最多请求 1 次 · 预留 ¥' + amount)
    await expect(consent.locator('.provider-question')).toHaveText(text)
    await fits(consent)
  }
  async function confirm() {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + path + 'suggest'),
      button(consent, '确认发送').click(),
    ])
    expect(response.status()).toBe(200)
    expect(await response.text()).not.toContain('PRIVATE_REASONING')
    await expect.poll(() => quotas.at(-1)?.day_attempts).toBe(offset + sent.length)
    await expect(cards).toHaveCount(sent.length)
  }
  try {
    const landing = await page.goto(origin)
    expect(await landing.headerValue('X-Shicai-Offline')).toBe(marker)
    verified = true
    await expect(page.locator('.assistant-summary')).toContainText('今日余 ¥')
    await button(page, '选号助手').click()
    await expect(select).toHaveValue('smart')
    await preview(pick, '0.032768')
    await button(consent, '取消').click()
    await expect(field).toHaveValue(pick)
    expect(sent).toHaveLength(0)
    await select.selectOption('deep')
    await preview(long, '0.057344')
    await page.screenshot({ path: tag + '-confirm.png' })
    await confirm()
    await expect(cards.last().locator('.chat-answer')).toHaveText('每注包含六个不同的红球和一个蓝球。'.repeat(35))
    await button(chat, '预算详情').click()
    await expect(details).toContainText('今日 · ' + (offset + 1) + ' 次请求')
    await expect(details).toContainText('上限 ¥30.00')
    await fits(details)
    await page.screenshot({ path: tag + '-budget.png' })
    await button(details, '关闭预算详情').click()
    await select.selectOption('quick')
    await preview(pick, '0.016384')
    await confirm()
    await expect(cards.last().locator('.numbers .ball')).toHaveCount(7)
    await fits(chat.locator('.chat-credit'))
    await fits(chat.locator('.chat-log'))
    await page.screenshot({ path: tag + '-quick.png' })
    await select.selectOption('smart')
    await preview(stop, '0.032768')
    await button(consent, '确认发送').click()
    await expect(button(chat, '停止等待')).toBeVisible()
    // Let the fixture enter its delayed response before aborting the browser fetch.
    await expect.poll(() => sent.length).toBe(3)
    await page.waitForTimeout(350)
    const [receipt] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + path + 'stop'), button(chat, '停止等待').click(),
    ])
    expect((await receipt.json()).accepted).toBe(true)
    await expect(chat.locator('.chat-notice')).toContainText('已停止等待')
    await expect.poll(async () => {
      await button(chat, '刷新额度').click()
      return quotas.at(-1)?.day_estimated
    }, { timeout: 10000 }).toBe((mobile ? 2 : 1) * 20800)
    await expect(cards).toHaveCount(2)
    await field.fill('给我一注，取近20期次数最多的6个红球和1个蓝球，同次数取小号。')
    await button(chat, '发送指令').click()
    await expect(chat).toContainText('本机按频次取号 · 不计次数')
    // Reopen from PostgreSQL. Keep the long answer, strip the request-only
    // fields, and never revive the stopped card or the local-only result.
    await button(chat, '会话历史').click()
    const history = page.getByRole('dialog', { name: '会话历史' })
    const [archive] = await Promise.all([
      page.waitForResponse(r => r.url().startsWith(origin + path) && r.url().includes('-') && r.request().method() === 'GET'),
      button(history, '继续对话第1项').click(),
    ])
    const data = await archive.json()
    expect(data.turns.length).toBe(2)
    for (const { suggestion } of data.turns) {
      expect(suggestion.message).toBe('')
      expect(suggestion.agent_mode).toBeUndefined()
    }
    expect(JSON.stringify(data)).not.toContain('PRIVATE_REASONING')
    await expect(cards.first().locator('.chat-answer')).toHaveText('每注包含六个不同的红球和一个蓝球。'.repeat(35))
    expect(sent).toEqual(['deep', 'quick', 'smart'])
    expect(errors).toEqual([])
  } catch (error) {
    await page.screenshot({ path: tag + '-failure.png' })
    throw error
  } finally {
    await context.close()
  }
}

try {
  await check(false)
  await check(true)
  console.log(engine + ' AI04 desktop and mobile passed with a mock provider')
} finally {
  await browser.close()
}
