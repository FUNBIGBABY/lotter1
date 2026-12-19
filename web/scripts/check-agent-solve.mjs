// Isolated local fixture only. The model transport is intercepted by the Python runner.
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { chromium, expect, webkit } from '@playwright/test'

const [engine, origin, ...extra] = process.argv.slice(2)
const marker = process.env.SHICAI_L05_FIXTURE
if (extra.length || !['chrome', 'webkit'].includes(engine) || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) ||
    !/^[a-f0-9]{32}$/.test(marker)) throw new Error('Run tests.check_live_questions --solve')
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
  const tag = 'test-results/ai08-' + engine + (mobile ? '-mobile' : '-desktop')
  const chat = dialog(page, '拾彩选号助手')
  const history = dialog(page, '会话历史')
  const consent = dialog(page, '确认选号条件')
  const field = chat.getByRole('textbox', { name: '输入选号指令' })
  const cards = chat.getByTestId('solve-evidence')
  const preview = consent.getByTestId('solve-preview')
  const five = '给我五注，每注三奇三偶，和值95到105，任意两注最多重复两个红球，蓝球全部不同'
  const individual = '给我三注，每注三奇三偶，第一注保留红球08、16，第二注不要蓝球08，第三注尽量和值95至105，每注不要3连号，蓝球尽量不同'
  const single = '帮我选一注，让红球有3个奇数3个偶数，和值95到105，别有连号。'
  async function submit(text) {
    await field.fill(text)
    await button(chat,'发送指令').click()
    await expect(preview).toBeVisible()
  }
  async function ask(text, count, paid = false, conflict = false) {
    const before = await cards.count()
    await submit(text)
    await expect(preview).toContainText('本机求解 · ' + count + ' 注')
    const checkbox = consent.getByRole('checkbox')
    await expect(checkbox).not.toBeChecked()
    if (paid) {
      await checkbox.check()
      await expect(consent).toContainText('最多请求 2 次')
    }
    const [res] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + path + 'suggest'),
      button(consent, paid ? '确认发送并生成' : '本机生成').click(),
    ])
    const body = await res.json()
    if (conflict) {
      expect(body.error.code).toBe('SOLVE_CONFLICT')
      await expect(chat.locator('.chat-notice')).toContainText('未调用模型')
      await expect(field).toHaveValue(text)
      await expect(cards).toHaveCount(before)
      return
    }
    expect(res.status(), body.error?.code).toBe(200)
    const { result } = body
    const data = result.solve_result
    expect(sent.at(-1).solve_spec).toEqual(data.spec)
    if (!paid) {
      expect(sent.at(-1).message).toBe('')
      expect(sent.at(-1).provider_consent).toBeUndefined()
      expect(sent.at(-1).agent_mode).toBeUndefined()
    }
    const picks = result.candidates ?? [result.candidate]
    expect(picks.length).toBe(count)
    expect(result.plan.ticket_ids.length).toBe(count)
    expect(data.requests).toBe(paid ? 2 : 0)
    await expect(cards).toHaveCount(before + 1)
    await expect(field).toHaveValue('')
    await expect(cards.last()).toContainText(paid ? 'DeepSeek 请求 2 次' : '本机免费')
    expect(await chat.locator('.chat-log').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    return { data, picks, result }
  }
  function validateFive(picks) {
    expect(new Set(picks.map(p => p.blue)).size).toBe(5)
    for (const [i, pick] of picks.entries()) {
      expect(pick.reds.filter(n => n % 2)).toHaveLength(3)
      const total = pick.reds.reduce((sum, n) => sum + n, 0)
      expect(total >= 95 && total <= 105).toBe(true)
      for (const other of picks.slice(0, i)) {
        expect(other.reds.filter(n => pick.reds.includes(n)).length).toBeLessThanOrEqual(2)
      }
    }
  }
  try {
    const landing = await page.goto(origin)
    expect(await landing.headerValue('X-Shicai-Offline')).toBe(marker)
    ready = true
    await expect(page.locator('.assistant-summary')).toContainText('今日余 ¥')
    await button(page, '选号助手').click()
    await submit('本机给我一注，全大，蓝球单')
    await expect(consent.getByRole('checkbox')).toHaveCount(0)
    await button(consent, '取消').click()
    await submit('本地帮我选一注，排除蓝球08')
    await expect(preview).toContainText(/蓝球\s*08/)
    await expect(consent.getByRole('checkbox')).toHaveCount(0)
    await button(consent, '取消').click()
    expect(sent).toHaveLength(0)
    await submit(five)
    await expect(preview).toContainText('最多重 2 个红球')
    await page.screenshot({ path: tag + '-preview.png' })
    await button(consent, '取消').click()
    expect(sent).toHaveLength(0)
    const group = await ask(five, 5)
    validateFive(group.picks)
    await expect(cards.last()).toContainText('共 10 对')
    await cards.last().getByText(/查看全部 10 对/).click()
    await expect(cards.last().locator('tbody tr')).toHaveCount(10)
    await expect(chat.locator('.batch-ticket .ball.red')).toHaveCount(30)
    await expect(chat.locator('.batch-ticket .ball.blue')).toHaveCount(5)
    await cards.last().scrollIntoViewIfNeeded()
    await page.screenshot({ path: tag + '-pairs.png' })
    const scoped = await ask(individual, 3)
    expect(scoped.picks[0].reds).toEqual(expect.arrayContaining([8, 16]))
    expect(scoped.picks[1].blue).not.toBe(8)
    const soft = await ask('给我两注，每注蓝球固定03，蓝球尽量不同', 2)
    expect(soft.data.met).toEqual([true, false])
    await expect(cards.last()).toContainText('未满足')
    await ask('三注各带08、16、21，红球两两最多重复两个', 3, true, true)
    await expect(chat.locator('.chat-notice')).toContainText('共同保留')
    const attributed = await ask(five, 5, true)
    validateFive(attributed.picks)
    expect(attributed.data.fallback).toBe(false)
    const one = await ask(single, 1, true)
    expect(one.data.fallback).toBe(true)
    await expect(cards.last()).toContainText('仅展示本机核算')
    await expect(chat).not.toContainText('蓝球 99')
    await page.reload()
    await button(page, '选号助手').click()
    await button(chat, '会话历史').click()
    await button(history, '继续对话第1项').click()
    await expect(cards).toHaveCount(5)
    await expect(chat.locator('.chat-user').filter({ hasText: five })).toHaveCount(0)
    await cards.first().getByText('查看逐项核验').click()
    await expect(cards.first()).toContainText('已满足')
    const repeated = await ask('同样的要求，再来一注', 1)
    expect(repeated.data.spec).toEqual(one.data.spec)
    expect(sent.at(-1).reference).toBeUndefined()
    await field.fill('第一组第二注蓝球是多少')
    await button(chat, '发送指令').click()
    await expect(chat.locator('.plan-review')).toContainText(String(group.picks[1].blue).padStart(2, '0'))
    expect(sent).toHaveLength(7)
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
  console.log(engine + ' AI08 local and optional DeepSeek solving, hard and soft rules, archives and all ten pairs passed')
} finally {
  await browser.close()
}
