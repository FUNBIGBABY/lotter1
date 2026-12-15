// Only the disposable L04 runner may supply this origin and its synthetic snapshot.
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { chromium, expect, webkit } from '@playwright/test'

const [engine, origin, ...extra] = process.argv.slice(2)
if (!['chrome', 'webkit'].includes(engine) || extra.length ||
    !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) || process.env.SHICAI_LIVE_CHECK !== origin) {
  throw new Error('Run through the isolated live-mode fixture')
}
const button = (root, name) => root.getByRole('button', { name, exact: true })
const dialog = (page, name) => page.getByRole('dialog', { name, exact: true })
const padded = numbers => numbers.map(n => String(n).padStart(2, '0'))
const system = existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
await mkdir('test-results', { recursive: true })
const browser = engine === 'webkit' ? await webkit.launch() :
  await chromium.launch({ channel: system ? 'chrome' : undefined })

async function check(mobile) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 360, height: 800 } : { width: 1366, height: 900 },
    hasTouch: mobile, isMobile: mobile, serviceWorkers: 'block',
  })
  context.setDefaultTimeout(12000)
  const tag = 'test-results/l04-' + engine + '-' + (mobile ? 'mobile' : 'desktop')
  const unexpected = [], sent = []
  let override
  context.on('weberror', () => unexpected.push('page error'))
  await context.route('**/*', route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== origin || url.pathname.startsWith('/api/v1/auth/') ||
        url.pathname.startsWith('/api/v1/assistant/') || url.pathname.startsWith('/api/v1/me/imports') ||
        url.pathname === '/migrate.html') {
      unexpected.push('unexpected destination, authentication or import')
      return route.abort()
    }
    if (url.pathname === '/api/v1/me/conversations/suggest') {
      const body = request.postDataJSON()
      if (body.suggestion?.action !== 'complete' || body.suggestion.provider_consent !== undefined) {
        unexpected.push('unexpected assistant request')
        return route.abort()
      }
      sent.push(body)
    }
    if (url.pathname === '/api/v1/draw-update' && override) return route.fulfill({ json: override })
    return route.continue()
  })
  const page = await context.newPage()
  const response = path => page.waitForResponse(r =>
    r.ok() && new URL(r.url()).pathname === '/api/v1/' + path).then(r => r.json())
  const saved = page.getByTestId('saved-ticket')
  const update = page.getByTestId('draw-update')
  const summary = update.locator('summary')
  const chat = dialog(page, '拾彩选号助手')
  const cards = chat.locator('.chat-reply:has(.numbers)')
  async function ready(status) {
    await expect(update).toHaveAttribute('data-status', status)
    await expect(summary).toContainText('真实开奖')
    await expect(button(page, '个人号码单')).toHaveAttribute('aria-pressed', 'true')
    await expect(page.locator('.assistant-summary')).toContainText('每日不限次')
    await expect(button(page, '刷新个人号码单')).toBeEnabled()
    await expect(button(page, '登录')).toHaveCount(0)
    await expect(page.locator('.migration-anchor')).toHaveCount(0)
    await expect(page.locator('body')).not.toContainText(/演示|模拟截止|填入示例|模拟核对|数据迁移/)
  }
  try {
    const [state, history, info] = await Promise.all([
      response('state'), response('draws'), response('draw-update'), page.goto(origin),
    ])
    // Between the record cutoff and publication the last visible row is pending.
    const pending = state.pending_issues.length === 1
    const initialStatus = pending ? 'review' : 'ok'
    await ready(initialStatus)
    expect(state).toMatchObject({ source: 'snapshot', history_count: 100 })
    const { generation, latest_draw: latest, current_issue: current } = state
    expect(history).toMatchObject({ source: 'snapshot', generation, current_code: current.code })
    expect(history.draws).toHaveLength(100)
    expect(history.draws.at(pending ? -2 : -1)).toEqual(latest)
    expect(info).toMatchObject({ status: initialStatus, generation, latest_code: latest.code, verified_count: 100 })
    await expect(page.locator('.latest')).toContainText(latest.code)
    const latestBalls = padded([...latest.reds, latest.blue])
    await expect(page.locator('.latest .ball')).toHaveText(latestBalls)
    await expect(page.locator('.draw-status')).toContainText(current.code)
    await expect(page.locator('.draw-source')).toContainText('预计开奖日 ' + current.draw_date)
    await expect(page.locator('.cutoff-time')).toContainText('个人选号截止')
    await expect(page.locator('.cutoff-time')).toHaveAttribute('datetime', current.cutoff_at)
    await expect(summary).toContainText(pending ? '部分开奖待核验' : '已核实 100 期')
    await summary.click()
    for (const [name, host] of [['广西福彩', 'www.gxcaipiao.com.cn'], ['上海福彩', 'www.swlc.net.cn']]) {
      const link = update.getByRole('link', { name })
      await expect(link).toBeVisible()
      expect(new URL(await link.getAttribute('href')).origin).toBe('https://' + host)
    }
    await expect(update).toContainText('下次自动检查')
    expect(await update.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await page.screenshot({ path: tag + '-sources.png' })
    await summary.click()

    // Desktop and mobile have different cookie jars and one private fixture database.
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
    await ready(initialStatus)
    await expect(saved).toHaveCount(before + 1)
    await expect(saved.last().locator('.ball')).toHaveText(padded(numbers))

    await button(page, '选号助手').click()
    await expect(chat).toBeVisible()
    const [reply] = await Promise.all([
      response('me/conversations/suggest'), button(chat, '保留已选并补齐').click(),
    ])
    expect(reply.result).toMatchObject({ simulated: true, source: 'snapshot', generation, issue: current.code })
    await expect(cards).toHaveCount(1)
    await expect(cards.locator('.ball')).toHaveCount(7)
    await expect(button(chat, '刷新额度')).toBeEnabled()
    await page.screenshot({ path: tag + '-chat.png' })
    await button(chat, '新建对话').click()
    await expect(cards).toHaveCount(0)
    await button(chat, '会话历史').click()
    const archive = dialog(page, '会话历史')
    await expect(archive.getByTestId('conversation-item')).toHaveCount(before + 1)
    const [detail] = await Promise.all([
      response('me/conversations/' + reply.conversation.id), button(archive, '继续对话第1项').click(),
    ])
    expect(detail.turns[0].result).toMatchObject({
      simulated: true, source: 'snapshot', generation, issue: current.code, candidate: reply.result.candidate,
    })
    await expect(cards).toHaveCount(1)

    // Override only the scheduler report. The same verified window and saved picks must remain available.
    for (const [status, label] of [['offline', '更新失败，保留上次数据'], ['review', '部分开奖待核验']]) {
      override = { ...info, status, issues: status === 'review' ? [latest.code] : [] }
      await page.reload()
      await ready(status)
      await expect(summary).toContainText(label)
      await expect(page.locator('.latest .ball')).toHaveText(latestBalls)
      await expect(saved).toHaveCount(before + 1)
      if (status === 'review') {
        await summary.click()
        await expect(update.locator('.live-warning')).toContainText(latest.code)
      }
      await page.screenshot({ path: tag + '-' + status + '.png' })
    }
    expect(sent).toHaveLength(1)
    expect(sent[0].mode).toBe('ordinary')
    expect(unexpected).toEqual([])
  } finally {
    await context.close()
  }
}

try {
  await check(false)
  await check(true)
  console.log(engine + ' live snapshot, update status, tickets and simulated assistant passed on desktop and mobile')
} finally {
  await browser.close()
}
