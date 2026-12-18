// Only run against a marked, disposable workspace with an intercepted model transport.
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { chromium, expect, webkit } from '@playwright/test'

const [engine, origin, ...extra] = process.argv.slice(2)
const marker = process.env.SHICAI_L06_FIXTURE
if (extra.length || !['chrome', 'webkit'].includes(engine) || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) ||
    !/^[a-f0-9]{32}$/.test(marker)) throw new Error('Run tests.check_live_batch instead')

const question = '根据最近20期走势推荐3注'
const sheet = [[1, 3, 6, 8, 14, 16, 7], [2, 4, 8, 9, 16, 28, 3], [5, 8, 10, 12, 15, 32, 1]]
const like = { color: 'red', num: 8, choice: 'like' }
const avoid = { color: 'red', num: 16, choice: 'exclude' }
const path = '/api/v1/me/conversations/'
const button = (root, name) => root.getByRole('button', { name, exact: true })
const dialog = (page, name) => page.getByRole('dialog', { name, exact: true })
const padded = values => values.map(n => String(n).padStart(2, '0'))
const system = existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
await mkdir('test-results', { recursive: true })
const browser = engine === 'webkit' ? await webkit.launch() :
  await chromium.launch({ channel: system ? 'chrome' : undefined })

async function check(mobile) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 360, height: 800 } : { width: 1440, height: 900 },
    hasTouch: mobile, isMobile: mobile, serviceWorkers: 'block',
  })
  context.setDefaultTimeout(12000)
  const tag = 'test-results/l06-' + engine + '-' + (mobile ? 'mobile' : 'desktop')
  const sent = [], writes = [], errors = []
  let fixture = false
  context.on('weberror', () => errors.push('page error'))
  await context.route('**/*', route => {
    const req = route.request()
    const url = new URL(req.url())
    const mutation = req.method() !== 'GET'
    if (url.origin !== origin || (mutation && (!fixture ||
        !/^\/api\/v1\/me\/(issues\/\d+\/picks|drafts\/\d+|preferences|conversations\/suggest)$/.test(url.pathname)))) {
      errors.push('unexpected destination or mutation')
      return route.abort()
    }
    if (url.pathname === path + 'suggest') {
      const input = req.postDataJSON()
      if (!fixture || input.suggestion?.action !== ['ask', 'suggest', 'complete'][sent.length]) {
        errors.push('unexpected or repeated model request')
        return route.abort()
      }
      sent.push(input)
    }
    if (mutation && url.pathname === '/api/v1/me/preferences') writes.push(req.postDataJSON())
    return route.continue()
  })
  const page = await context.newPage()
  const main = page.getByTestId('pick-row'), rows = page.getByTestId('candidate-row')
  const saved = page.getByTestId('saved-ticket')
  const chat = dialog(page, '拾彩选号助手'), prefs = dialog(page, '偏好记忆')
  const groups = chat.locator('.batch-results')
  const consent = dialog(page, '确认本次 DeepSeek 请求')
  const field = chat.getByRole('textbox', { name: '输入选号指令' })
  const remaining = () => '总余量 ' + (50 - (mobile ? 3 : 0) - sent.length) + ' 次'
  const noOverflow = async el => expect(await el.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true)
  const response = pathname => page.waitForResponse(r => new URL(r.url()).pathname === pathname)
    .then(async r => {
      const data = await r.json()
      expect(r.status(), data.error?.code).toBe(200)
      return data
    })
  async function submit(text) {
    await field.fill(text)
    await button(chat, '发送指令').click()
  }
  async function checkFacts(panel, { candidates, statistics }) {
    // Independent of the app's ranking code. synthetic_pages fixes six reds and
    // cycles blue 01..16 through 100 verified draws, ending on 04.
    const size = statistics.sample_size
    const blues = Array(16).fill(0)
    for (let i = 100 - size; i < 100; i++) blues[i % 16]++
    const summary = panel.locator('summary')
    await expect(summary).toHaveText('逐注核算 · 共 ' + candidates.length + ' 注')
    await expect(panel).toHaveJSProperty('open', false)
    await summary.click()
    const facts = panel.locator('.ticket-fact-row')
    await expect(facts).toHaveCount(candidates.length)
    await expect(facts.first()).toBeVisible()
    await expect(panel).toContainText('本次 ' + size + ' 期')
    for (const [i, { reds, blue }] of candidates.entries()) {
      const row = facts.nth(i)
      const odd = reds.filter(n => n % 2 === 1).length
      const small = reds.filter(n => n <= 16).length
      const zones = [0, 11, 22].map(low => reds.filter(n => n > low && n <= low + 11).length)
      await expect(row.locator('h4')).toHaveText('第 ' + (i + 1) + ' 注')
      await expect(row.locator('.ticket-metrics dd')).toHaveText([
        String(reds.reduce((a, b) => a + b)), String(reds[5] - reds[0]),
        odd + ':' + (6 - odd), small + ':' + (6 - small), zones.join(':'),
      ])
      const hits = reds.map(n => [1, 4, 5, 10, 12, 33].includes(n))
      const count = blues[blue - 1]
      const rank = 1 + blues.filter(n => n > count).length
      const table = row.locator('table')
      await expect(table.locator('thead th')).toHaveText(['球号', ...padded(reds).map(n => '红' + n), '蓝' + padded([blue])[0]])
      await expect(table.locator('tbody td')).toHaveText([
        ...hits.map(hit => hit ? String(size) : '0'), String(count),
        ...hits.map(hit => hit ? '1' : '7'), String(rank),
      ])
    }
    if (size === 20) {
      await expect(facts.locator('.ticket-groups dd')).toHaveText(['无', '06、16', '无', '02、32', '04、05', '无'])
    }
    await noOverflow(panel)
    await noOverflow(chat.locator('.chat-log'))
    await summary.click()
    await expect(facts.first()).toBeHidden()
  }
  async function learn() {
    await button(chat, '偏好记忆').click()
    const toggle = prefs.getByRole('switch', { name: '长期偏好记忆' })
    await expect(toggle).toHaveAttribute('aria-checked', 'false')
    await expect(button(prefs, '从号码单学习')).toHaveCount(0)
    await toggle.click()
    await button(prefs, '从号码单学习').click()
    const save = button(prefs, '确认保存为喜欢')
    await expect(save).toBeDisabled()
    await expect(prefs.getByRole('checkbox')).toHaveCount(2)
    await expect(prefs.getByRole('checkbox', { name: '喜欢红球 16' })).not.toBeChecked()
    await prefs.getByRole('checkbox', { name: '喜欢红球 08' }).check()
    await expect(save).toBeEnabled()
    await noOverflow(prefs.locator('.pref-scroll'))
    await page.screenshot({ path: tag + '-learn.png' })
    expect(writes).toHaveLength(1)
    expect(writes[0]).toMatchObject({ enabled: true })
    await save.click()
    const items = prefs.getByTestId('preferences').getByRole('button')
    await expect(items).toHaveText(['08喜欢红球'])
    expect(writes[1].items).toEqual([like])
    await prefs.getByLabel('偏好类型', { exact: true }).selectOption('exclude')
    await prefs.getByLabel('偏好号码', { exact: true }).fill('16')
    await button(prefs, '保存偏好').click()
    await expect(items).toHaveText(['08喜欢红球', '16排除红球'])
    await button(prefs, '从号码单学习').click()
    await expect(prefs.getByRole('checkbox')).toHaveCount(0)
    await button(prefs, '返回选号助手').click()
    expect(sent).toHaveLength(0)
  }
  async function confirm(count, temporary = false) {
    const before = sent.length
    await expect(consent).toContainText(count + ' 注')
    await expect(consent.getByRole('checkbox')).toHaveCount(0)
    await noOverflow(consent)
    const [reply] = await Promise.all([response(path + 'suggest'), button(consent, '确认发送').click()])
    expect(sent).toHaveLength(before + 1)
    const input = sent.at(-1)
    expect(input.mode).toBe(temporary ? 'temporary' : 'ordinary')
    expect(input.suggestion).toMatchObject({ count, provider_consent: 'deepseek' })
    const { result } = reply
    expect(result).toMatchObject({ source: 'snapshot', simulated: false, candidate: null })
    expect(result.reference == null).toBe(true)
    expect(result.candidates).toHaveLength(count)
    expect(new Set(result.candidates.map(t => [...t.reds, t.blue].join(','))).size).toBe(count)
    await expect(groups).toHaveCount(temporary ? 1 : sent.length)
    const batch = groups.last()
    const tickets = batch.locator('.batch-ticket')
    await expect(tickets).toHaveCount(count)
    for (const [i, { reds, blue }] of result.candidates.entries()) {
      await expect(tickets.nth(i).locator('.ball')).toHaveText(padded([...reds, blue]))
    }
    await checkFacts(chat.getByTestId('ticket-facts').last(), result)
    await noOverflow(batch)
    await noOverflow(chat.locator('.chat-log'))
    await expect(chat).toContainText(remaining())
    await expect(button(chat, '刷新额度')).toBeEnabled()
    return reply
  }
  try {
    const landing = await page.goto(origin)
    expect(await landing.headerValue('X-Shicai-Offline')).toBe(marker)
    fixture = true
    await expect(page.locator('.assistant-summary')).toContainText(remaining())
    await expect(button(page, '刷新个人号码单')).toBeEnabled()
    // The mobile context must read the very same picks through a fresh cookie jar.
    if (!mobile) {
      for (const [index, values] of sheet.entries()) {
        for (const [i, n] of values.entries()) {
          await main.locator('[data-ball=' + (i === 6 ? 'blue-' : 'red-') + n + ']').click()
        }
        await button(page, '加入个人号码单').click()
        await expect(saved).toHaveCount(index + 1)
        await expect(button(page, '刷新个人号码单')).toBeEnabled()
      }
    }
    await expect(saved).toHaveCount(3)
    await button(page, '选号助手').click()
    await learn()
    await submit('生成 6 注')
    await expect(chat.locator('.chat-notice')).toContainText('2 至 5 注')
    await submit('保留红球 01、02、03、04、05、06，保留蓝球 07，生成 3 注')
    await expect(chat.locator('.chat-notice')).toContainText('不同组合不足')
    await expect(consent).toHaveCount(0)
    await submit(question)
    await expect(consent.locator('.provider-question')).toHaveText(question)
    await button(consent, '取消').click()
    await expect(field).toHaveValue(question)
    expect(sent).toHaveLength(0)
    await submit(question)
    const first = await confirm(3)
    expect(sent[0].memory_version).toBeUndefined()
    expect(sent[0].suggestion).toMatchObject({ message: question, question_consent: true, analysis_consent: true })
    expect(first.result.statistics.sample_size).toBe(20)
    await expect(button(groups.first(), '第1注放到图上')).toBeDisabled()
    await expect(button(groups.first(), '第2注放到图上')).toBeEnabled()
    await submit('按我的偏好选3注')
    const second = await confirm(3)
    expect(second.memory).toMatchObject({ version: sent[1].memory_version, applied: [like, avoid], skipped: [] })
    for (const { reds } of second.result.candidates) {
      expect(reds).toContain(8)
      expect(reds).not.toContain(16)
    }
    await groups.last().scrollIntoViewIfNeeded()
    await page.screenshot({ path: tag + '-batch.png' })
    // Placing twice skips the saved duplicate and reuses the two unsaved rows.
    for (let i = 0; i < 2; i++) {
      await button(groups.first(), '整组放到图上').click()
      await expect(chat).toHaveCount(0)
      await expect(rows).toHaveCount(2)
      await expect(rows.first()).toHaveAttribute('data-active', 'true')
      await expect(main.locator('[data-ball][aria-pressed=true]')).toHaveCount(0)
      for (const [j, ticket] of first.result.candidates.slice(1).entries()) {
        await expect(rows.nth(j).locator('[data-ball][aria-pressed=true]')).toHaveText(padded([...ticket.reds, ticket.blue]))
      }
      if (!i) await button(page, '选号助手').click()
    }
    await button(main, '聚焦主选号行').click()
    const red = main.locator('[data-ball=red-10]')
    await red.click()
    await button(page, '选号助手').click()
    await button(chat, '临时对话').click()
    await expect(groups).toHaveCount(0)
    await expect(button(chat, '从号码单学习')).toHaveCount(0)
    await button(chat, '多注选号').click()
    const options = dialog(page, '多注选号')
    await button(options, '5 注').click()
    await options.getByRole('checkbox', { name: '保留本行已选号码' }).check()
    await noOverflow(options)
    await page.screenshot({ path: tag + '-options.png' })
    await button(options, '下一步').click()
    const temp = await confirm(5, true)
    expect(temp.conversation).toBeNull()
    expect(sent[2].memory_version).toBeUndefined()
    for (const t of temp.result.candidates) expect(t.reds).toContain(10)
    await button(groups.first(), '第5注放到图上').click()
    await expect(rows).toHaveCount(1)
    const chosen = temp.result.candidates[4]
    await expect(rows.locator('[data-ball][aria-pressed=true]')).toHaveText(padded([...chosen.reds, chosen.blue]))
    await button(page, '选号助手').click()
    await button(chat, '结束临时对话').click()
    await expect(groups).toHaveCount(0)
    // Editing and removing learned preferences leaves archived tickets intact.
    await button(chat, '查看我的偏好').click()
    await prefs.getByLabel('偏好号码', { exact: true }).fill('08')
    await button(prefs, '保存偏好').click()
    await expect(prefs.getByTestId('preferences')).toContainText('08保留红球')
    await button(prefs, '移除红球 08').click()
    await button(prefs, '确认移除').click()
    await expect(prefs.getByTestId('preferences').getByRole('button')).toHaveText(['16排除红球'])
    await button(prefs, '清空偏好').click()
    await button(prefs, '确认清空').click()
    await expect(prefs.getByTestId('preferences').getByRole('button')).toHaveCount(0)
    const toggle = prefs.getByRole('switch', { name: '长期偏好记忆' })
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-checked', 'false')
    await button(prefs, '返回选号助手').click()
    await button(chat, '会话历史').click()
    const history = dialog(page, '会话历史')
    await expect(history.getByTestId('conversation-item')).toHaveCount(mobile ? 2 : 1)
    const [archive] = await Promise.all([
      response(path + first.conversation.id), button(history, '继续对话第1项').click(),
    ])
    expect(archive.turns).toHaveLength(2)
    for (const [i, { suggestion, result }] of archive.turns.entries()) {
      expect(suggestion).toMatchObject({ count: 3, message: '' })
      for (const key of ['analysis_consent', 'provider_consent', 'question_consent', 'reference_consent', 'reference']) {
        expect(suggestion[key] == null).toBe(true)
      }
      expect(result.candidates).toEqual([first, second][i].result.candidates)
    }
    await expect(groups).toHaveCount(2)
    await expect(groups.locator('.batch-ticket')).toHaveCount(6)
    await expect(chat.getByTestId('ticket-facts')).toHaveCount(2)
    for (const [i, reply] of [first, second].entries()) {
      await checkFacts(chat.getByTestId('ticket-facts').nth(i), reply.result)
    }
    await expect(chat).toContainText('喜欢红球 08')
    await button(chat, '关闭助手').click()
    await expect(saved).toHaveCount(3)
    await expect(rows).toHaveCount(2)
    await expect(red).toHaveAttribute('aria-pressed', 'true')
    await Promise.all([
      page.waitForResponse(r => r.ok() && r.url().includes('/me/drafts/') && r.request().method() === 'PUT'),
      red.click(),
    ])
    expect(sent).toHaveLength(3)
    expect(errors).toEqual([])
  } finally {
    await context.close()
  }
}

try {
  await check(false)
  await check(true)
  console.log(engine + ' L06 offline batches, local learning, placement, temporary mode and archive passed')
} finally {
  await browser.close()
}
