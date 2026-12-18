// Isolated local fixture only. The model transport is intercepted by the Python runner.
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { chromium, expect, webkit } from '@playwright/test'

const [engine, origin, ...extra] = process.argv.slice(2)
const marker = process.env.SHICAI_L05_FIXTURE
if (extra.length || !['chrome', 'webkit'].includes(engine) || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) ||
    !/^[a-f0-9]{32}$/.test(marker)) throw new Error('Run tests.check_live_questions --revisions')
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
      req.method() === 'POST' && [path+'suggest', path+'revise'].includes(url.pathname)))) {
      errors.push('unexpected request')
      return route.abort()
    }
    if (req.method() === 'POST') sent.push(req.postDataJSON())
    return route.continue()
  })
  const tag = 'test-results/ai09-' + engine + (mobile ? '-mobile' : '-desktop')
  const chat = dialog(page, '拾彩选号助手')
  const history = dialog(page, '会话历史')
  const consent = dialog(page, '确认选号条件')
  const field = chat.getByRole('textbox', { name: '输入选号指令' })

  const versions = chat.locator('.chat-log .plan-version')
  const preview = chat.getByTestId('plan-changes')
  const input = async text => {
    await field.fill(text)
    await button(chat, '发送指令').click()
  }
  const reply = (p, endpoint) => p.waitForResponse(r => r.url() === origin + path + endpoint)
  async function generate() {
    await input('给我三注，每注三奇三偶，蓝球都不同')
    const [res] = await Promise.all([reply(page, 'suggest'), button(consent, '本机生成').click()])
    const data = await res.json()
    expect(res.status(), data.error?.code).toBe(200)
    expect(data.result.solve_result.requests).toBe(0)
    await expect(versions).toHaveCount(1)
    return data.result
  }
  async function confirm(revision, parent) {
    const [res] = await Promise.all([reply(page, 'revise'), button(preview, '确认生成新版本').click()])
    const body = await res.json()
    expect(res.status(), body.error?.code).toBe(200)
    const card = body.turn.result
    expect(card.plan.revision).toBe(revision)
    expect(card.plan.parent_revision).toBe(parent)
    expect(card.solve_result.requests).toBe(0)
    expect(card.solve_result.met).toEqual([true, true])
    await expect(preview).toHaveCount(0)
    await expect(versions).toHaveCount(revision)
    return card
  }
  async function resume(p) {
    const panel = dialog(p, '拾彩选号助手')
    await button(p, '选号助手').click()
    await button(panel, '会话历史').click()
    await button(dialog(p, '会话历史'), '继续对话第1项').click()
    await expect(panel.locator('.plan-version').first()).toBeAttached()
    return panel
  }
  try {
    const landing = await page.goto(origin)
    expect(await landing.headerValue('X-Shicai-Offline')).toBe(marker)
    ready = true
    await expect(page.locator('.assistant-summary')).toContainText('今日余 ¥')
    await button(page, '选号助手').click()
    const root = await generate()
    const tickets = root.candidates
    const free = Array.from({length:16}, (_,i) => i+1).find(n => !tickets.some(p => p.blue === n))
    const command = '只改第二注蓝球为 ' + String(free).padStart(2, '0') + '，其他别动'
    // Hold one archive read until the instruction has already changed.
    let release, started
    const reading = new Promise(resolve => { started = resolve })
    const hold = new Promise(resolve => { release = resolve })
    await page.route(url => url.origin === origin && new RegExp(path + '[0-9a-f-]{36}$').test(url.pathname), async route => {
      const response = await route.fetch({ maxRedirects: 0 })
      started()
      await hold
      // The browser can finish aborting this exact read before release.
      await route.fulfill({ response }).catch(error => {
        if (!error.message.includes('Route is already handled')) throw error
      })
    }, { times: 1 })
    await input(command)
    await reading
    await field.fill('第二注蓝球换一个')
    release()
    await expect(button(chat, '发送指令')).toBeEnabled()
    await expect(preview).toHaveCount(0)
    await input('第二注蓝球改成' + tickets[0].blue)
    await expect(chat.locator('.chat-notice')).toContainText('冲突')
    await input(command)
    await expect(preview).toContainText('其他 2 注不变')
    await preview.locator('summary').click()
    expect(await chat.locator('.chat-log').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.screenshot({ path: tag + '-edit.png' })
    await button(preview, '取消').click()
    await expect(field).toHaveValue(command)
    expect(sent).toHaveLength(1)
    // A second tab previews the same source. Its late write must roll back.
    const other = await context.newPage()
    await other.goto(origin)
    const second = await resume(other)
    await second.getByRole('textbox', { name: '输入选号指令' }).fill(command)
    await button(second, '发送指令').click()
    await expect(second.getByTestId('plan-changes')).toBeVisible()
    await input(command)
    const v2 = await confirm(2,1)
    const expected = structuredClone(tickets)
    expected[1].blue = free
    expect(v2.candidates).toEqual(expected)
    expect(v2.plan.ticket_ids).toEqual(root.plan.ticket_ids)
    expect(sent.at(-1).edit).toEqual({ color: 'blue', remove: tickets[1].blue, replace_with: free })
    const [stale] = await Promise.all([reply(other, 'revise'), button(second, '确认生成新版本').click()])
    expect((await stale.json()).error.code).toBe('VERSION_CONFLICT')
    await other.close()
    await page.bringToFront()
    await input('撤销')
    await expect(preview).toContainText('撤销预览')
    expect((await confirm(3,2)).candidates).toEqual(tickets)
    await input('再对比')
    await expect(preview).toContainText('第 2 版 与 第 3 版')
    await button(preview,'收起对比').click()
    await page.reload()
    await resume(page)
    await expect(versions).toHaveCount(3)
    await button(chat, '改这一组').first().click()
    const editor = chat.getByTestId('batch-editor')
    await editor.getByLabel('要改的注').selectOption('3')
    await editor.getByLabel('要换的球').selectOption('red-' + tickets[2].reds[0])
    await button(editor, '预览改号').click()
    await expect(preview).toContainText('红球')
    const v4 = await confirm(4,1)
    expect(v4.candidates.slice(0,2)).toEqual(tickets.slice(0,2))
    expect(v4.candidates[2].reds).not.toContain(tickets[2].reds[0])
    expect(v4.candidates[2].blue).toBe(tickets[2].blue)
    await input('对比第1组第2版和第4版')
    await expect(preview).toContainText('第 2 版 与 第 4 版')
    await expect(preview).toContainText('红球')
    await expect(preview).toContainText('蓝球')
    await page.screenshot({ path: tag + '-compare.png' })
    await button(preview,'收起对比').click()
    await input('恢复到第二版')
    expect((await confirm(5,4)).candidates).toEqual(expected)
    expect(sent).toHaveLength(6)
    await button(chat, '临时对话').click()
    await expect(button(chat, '结束临时对话')).toBeVisible()
    await generate()
    await input('第二注蓝球换一个')
    await button(preview,'确认生成新版本').click()
    await expect(versions).toHaveCount(2)
    await button(chat,'撤销这次修改').click()
    await button(preview,'确认生成新版本').click()
    await expect(versions).toHaveCount(3)
    expect(sent).toHaveLength(7)
    await button(chat, '结束临时对话').click()
    await button(chat, '会话历史').click()
    await button(history, '继续对话第1项').click()
    await expect(versions).toHaveCount(5)
    await input('第一组第二版第二注蓝球是多少')
    await expect(chat.locator('.plan-review')).toContainText(String(free).padStart(2,'0'))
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
  console.log(engine + ' AI09 preview, cancel, conflict, undo, comparison, branch, restore and temporary isolation passed')
} finally {
  await browser.close()
}
