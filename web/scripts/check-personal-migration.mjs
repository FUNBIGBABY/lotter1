// Driven only by tests.check_personal_migration with two freshly started local servers.
import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { chromium, expect, webkit } from '@playwright/test'
import { addGuestData, localRecords } from './check-imports.mjs'
import { synced } from './check-sync.mjs'

const [engine, origin, stage] = process.argv.slice(2)
if (!['chrome', 'webkit'].includes(engine) || !['migrate', 'restart'].includes(stage) ||
    !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) || process.env.SHICAI_MIGRATION_CHECK !== origin) {
  throw new Error('Run through the disposable personal migration fixture')
}
const browser = engine === 'webkit' ? await webkit.launch() :
  await chromium.launch({ channel: existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe') ? 'chrome' : undefined })
const mobile = engine === 'webkit'
const button = (root, name) => root.getByRole('button', { name, exact: true })
const context = await browser.newContext({
  viewport: mobile ? { width: 360, height: 800 } : { width: 1366, height: 900 },
  isMobile: mobile, hasTouch: mobile,
})
context.setDefaultTimeout(9500)
const unexpected = []
const imports = []
context.on('weberror', event => unexpected.push(event.error().message))
await context.route('**/*', async route => {
  const request = route.request()
  const url = new URL(request.url())
  if (url.origin !== origin) {
    unexpected.push('external request')
    return route.abort()
  }
  if (url.pathname.endsWith('/me/imports')) {
    imports.push(request.postDataJSON())
    if (mobile && imports.length === 1) {
      // Commit on the server, then lose only the response. A manual retry
      // after a reload must use the same id and return the stored receipt.
      const accepted = await route.fetch()
      expect(accepted.status()).toBe(200)
      return route.abort()
    }
  }
  return route.continue()
})
const page = await context.newPage()
const box = name => page.getByRole('dialog', { name, exact: true })
const menu = box('数据迁移')
const chat = box('拾彩选号助手')
const prefs = box('偏好记忆')
const fileDialog = box('导入迁移文件')
const row = page.getByTestId('pick-row')
const saved = page.getByTestId('saved-ticket')
const personal = button(page, '个人号码单')
const open = () => button(page, '数据迁移').click()
const shot = name => page.screenshot({ path: 'test-results/l03-' + engine + '-' + name + '.png' })
const fit = async dialog => {
  await expect(dialog).toBeVisible()
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true)
}
async function download(name) {
  const another = await context.newPage()
  await another.goto(origin + '/migrate.html')
  const wait = another.waitForEvent('download')
  await button(another, '导出' + name + '记录').click()
  const item = await wait
  const buffer = await readFile(await item.path())
  const data = JSON.parse(buffer.toString())
  expect(data.format).toBe('shicai-records')
  expect(data.records.picks).toHaveLength(1)
  expect(data.records.analyses).toHaveLength(1)
  expect(buffer.toString()).not.toMatch(/csrf|example.invalid|session|conversation|preference/i)
  await another.close()
  return { name: item.suggestedFilename(), mimeType: 'application/json', buffer }
}
async function migrate() {
  await button(page, '本机号码单').click()
  await addGuestData(page)
  const original = await localRecords(page)
  const numbers = await saved.locator('.ball').allTextContents()
  const file = await download('本机')
  await personal.click()
  await synced(page)
  await row.locator('[data-ball=red-7]').click()
  await synced(page)
  await open()
  await button(menu, '导入本机记录').click()
  await expect(box('导入本机记录')).toContainText('1 注')
  await button(box('导入本机记录'), '暂不导入').click()
  await open()
  const input = menu.locator('input[type=file]')
  await input.setInputFiles({ ...file, buffer: Buffer.from('{"records":{}}') })
  await expect(menu.getByRole('alert')).toBeVisible()
  await input.setInputFiles(file)
  for (const name of ['选号记录', '常用号码', '走势图标记']) {
    const checkbox = fileDialog.getByRole('checkbox', { name })
    await expect(checkbox).not.toBeChecked()
    await checkbox.check()
  }
  await expect(button(fileDialog, '确认导入')).toBeDisabled()
  await fileDialog.getByRole('radio', { name: '两份都保留' }).check()
  await fit(fileDialog)
  await shot('conflict')
  await fileDialog.getByText('核对待导入的 4 项记录').click()
  await expect(fileDialog.locator('.import-rows li')).toHaveCount(4)
  await fit(fileDialog)
  expect(imports).toHaveLength(0)
  await button(fileDialog, '确认导入').click()
  let receipt = fileDialog
  if (mobile) {
    await expect(button(fileDialog, '重试原导入')).toBeEnabled()
    await page.reload()
    await open()
    await button(menu, '继续上次导入').click()
    receipt = box('继续上次导入')
    const result = page.waitForResponse(r => r.url().endsWith('/me/imports'))
    await button(receipt, '重试原导入').click()
    expect(await (await result).json()).toMatchObject({ replayed: true, imported: 4 })
    expect(imports[0]).toEqual(imports[1])
  }
  await expect(receipt).toContainText('已导入 4 项')
  await button(receipt, '完成').click()
  await expect(saved.locator('.ball')).toHaveText(numbers)
  expect(await localRecords(page)).toEqual(original)
  await open()
  await input.setInputFiles(file)
  await expect(fileDialog).toContainText('自动跳过')
  await expect(button(fileDialog, '确认导入')).toBeDisabled()
  await button(fileDialog, '暂不导入').click()
  expect(imports).toHaveLength(mobile ? 2 : 1)
  await button(page, '选号助手').click()
  await button(chat, '保留已选并补齐').click()
  await expect(chat.locator('.chat-reply:has(.numbers)')).toHaveCount(1)
  await button(chat, '偏好记忆').click()
  const toggle = prefs.getByRole('switch')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-checked', 'true')
  await button(prefs, '返回选号助手').click()
  await chat.getByRole('textbox', { name: '输入选号指令' }).fill('记住红球16')
  await button(chat, '发送指令').click()
  await button(prefs, '确认保存').click()
  await expect(prefs.getByTestId('preferences')).toContainText('16')
}

async function restart() {
  await expect(saved).toHaveCount(1)
  await expect(row.locator('[aria-pressed=true] .digit')).toHaveText(['07'])
  await expect(page.getByTestId('mark-circle')).toHaveCount(1)
  await button(page, '常用号码').click()
  await expect(page.getByTestId('favorite-entry')).toHaveCount(2)
  await button(page, '关闭').click()
  await open()
  await fit(menu)
  await shot('menu')
  await button(menu, '导入的草稿').click()
  await expect(page.getByTestId('imported-draft')).toContainText('红 03')
  await button(page, '关闭').click()
  await button(page, '选号助手').click()
  await button(chat, '查看我的偏好').click()
  await expect(prefs.getByTestId('preferences')).toContainText('16')
  await button(prefs, '返回选号助手').click()
  await button(chat, '会话历史').click()
  await button(box('会话历史'), '继续对话第1项').click()
  await expect(chat.locator('.chat-reply:has(.numbers)')).toHaveCount(1)
  await download('个人')
  expect(imports).toHaveLength(0)
}

try {
  await mkdir('test-results', { recursive: true })
  await page.goto(origin)
  await expect(personal).toHaveAttribute('aria-pressed', 'true')
  await synced(page)
  if (stage === 'migrate') await migrate()
  else await restart()
  expect(unexpected).toEqual([])
  console.log(engine + ' OK: ' + stage + ', ' + imports.length + ' import requests')
} finally {
  await browser.close()
}
