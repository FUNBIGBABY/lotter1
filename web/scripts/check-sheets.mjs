// Run via tests.serve_account with a disposable local database.
import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { chromium, expect, webkit } from '@playwright/test'
import { savePersonal, checkReconnect, checkArchive, synced } from './check-sync.mjs'
import { checkImports } from './check-imports.mjs'
import { checkRetry } from './check-retry.mjs'
import { checkDeletion } from './check-deletion.mjs'
import { checkRollout } from './check-rollout.mjs'
import { checkBoundaries } from './check-boundaries.mjs'
import { checkConversations, checkFollowUps, checkProvider, checkQuestions } from './check-conversations.mjs'
import { checkPreferences } from './check-preferences.mjs'
import { checkTemporaryMemory } from './check-temporary-memory.mjs'

const [engine, origin, inbox, suite = '--sheets'] = process.argv.slice(2)
if (!['chrome', 'webkit'].includes(engine) || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) {
  throw new Error('Run through the isolated account preview')
}
const lines = createInterface({ input: process.stdin })
const replies = lines[Symbol.asyncIterator]()
async function fixture(action) {
  process.stdout.write(action + '\n')
  expect((await replies.next()).value).toBe('ok')
}
const checks = {
  '--sheets': checkSheets,
  '--imports': checkImports,
  '--retry': checkRetry,
  '--deletion': checkDeletion,
  '--rollout': checkRollout,
  '--boundaries': checkBoundaries,
  '--conversations': checkConversations,
  '--provider': checkProvider,
  '--questions': checkQuestions,
  '--follow-ups': checkFollowUps,
  '--preferences': checkPreferences,
  '--temporary-memory': checkTemporaryMemory,
}
if (!Object.hasOwn(checks, suite)) throw new Error('Unknown account exercise')
const output = 'test-results/' + suite.slice(2) + '-' + engine + '/'
await mkdir(output, { recursive: true })
const system = existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
const browser = engine === 'webkit' ? await webkit.launch() :
  await chromium.launch({ channel: system ? 'chrome' : undefined })
const errors = []
const writes = []
const button = (p, name) => p.getByRole('button', { name, exact: true })
const row = p => p.getByTestId('pick-row')
const draft = p => row(p).locator('[aria-pressed=true] .digit')
const tickets = p => p.getByTestId('saved-ticket')
const dialog = p => p.getByRole('dialog')
const ready = async p => {
  await expect(button(p, '加入账号号码单')).toBeEnabled()
  await expect(p.locator('.selection')).not.toHaveAttribute('inert', '')
}
async function device(width, issue = '2026142') {
  const context = await browser.newContext({ viewport: { width, height: 844 }, isMobile: width < 500, hasTouch: width < 500 })
  context.setDefaultTimeout(10000)
  context.on('page', page => page.on('pageerror', e => errors.push(e.name)))
  context.on('request', req => {
    const url = new URL(req.url())
    if (url.origin !== origin && url.protocol.startsWith('http')) errors.push('unexpected origin')
    if (!url.pathname.startsWith('/api/v1/me/')) return
    if (!req.headers()['x-csrf-token']) errors.push('missing session binding')
    if (req.method() !== 'GET' && url.pathname.includes('/picks')) writes.push({ method: req.method(), data: req.postDataJSON() })
  })
  const p = await context.newPage()
  await p.goto(origin)
  if (issue) await expect(row(p)).toHaveAttribute('data-code', issue)
  return p
}
async function signIn(p, address, isNew) {
  await button(p, '登录').click()
  await p.getByLabel('邮箱', { exact: true }).fill(address + '@example.invalid')
  await button(p, '获取验证码').click()
  const code = p.getByLabel('验证码', { exact: true })
  await expect(code).toBeVisible()
  await code.fill((await readFile(inbox, 'utf8')).trim().split(/\r?\n/)[1])
  await button(p, '验证并继续').click()
  if (isNew) await button(p, '确认创建账号').click()
}
async function login(p, address, isNew) {
  await signIn(p, address, isNew)
  await ready(p)
}
async function logout(p) {
  await button(p, '我的账号').click()
  await button(p, '退出登录').click()
  await expect(button(p, '登录')).toBeVisible()
  await expect(p.getByTestId('account-history')).toHaveCount(0)
}
async function shot(p, name) {
  expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await p.screenshot({ path: output + name + '.png' })
}
async function refresh(p, code) {
  await p.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(row(p)).toHaveAttribute('data-code', code)
  await ready(p)
}

async function checkSheets() {
  const desk = await device(1366)
  await button(desk, '随机一注').click()
  await button(desk, '加入号码单').click()
  await expect(tickets(desk)).toHaveCount(1)
  const original = await tickets(desk).locator('.ball').allTextContents()
  await row(desk).locator('[data-ball="red-3"]').click()
  await signIn(desk, 'alice', true)
  await button(desk, '暂不导入').click()
  await expect(button(desk, '本机号码单')).toHaveAttribute('aria-pressed', 'true')
  await expect(draft(desk)).toHaveText(['03'])
  await expect(tickets(desk).locator('.ball')).toHaveText(original)
  await button(desk, '账号号码单').click()
  await ready(desk)
  await expect(tickets(desk)).toHaveCount(0)
  await expect(draft(desk)).toHaveCount(0)
  await row(desk).locator('[data-ball="red-3"]').click()
  expect(writes).toHaveLength(0)

  // Drop the response only after the server has accepted the add.
  await desk.route('**/me/issues/2026142/picks', async route => {
    const res = await route.fetch()
    expect(res.ok()).toBe(true)
    await route.abort('failed')
  }, { times: 1 })
  await button(desk, '随机补齐').click()
  const first = await draft(desk).allTextContents()
  await button(desk, '加入账号号码单').click()
  await expect(desk.getByTestId('account-warning')).toContainText('重试')
  await expect(draft(desk)).toHaveText(first)
  await expect(tickets(desk)).toHaveCount(0)
  await button(desk, '重试原操作').click()
  await expect(tickets(desk).locator('.ball')).toHaveText(first)
  await expect(draft(desk)).toHaveCount(0)
  expect(writes[1]).toEqual(writes[0])
  expect(Object.keys(writes[0].data).sort()).toEqual(['base_version', 'blue', 'draft_version', 'origin', 'reds', 'request_id'])
  for (let i = 2; i <= 5; i++) {
    await ready(desk)
    await button(desk, '随机一注').click()
    await button(desk, '加入账号号码单').click()
    await expect(tickets(desk)).toHaveCount(i)
  }
  await button(desk, '移除第5注').click()
  await expect(tickets(desk)).toHaveCount(4)
  await button(desk, '撤销删除').click()
  await expect(tickets(desk)).toHaveCount(5)
  await savePersonal(desk)

  await fixture('resend')
  const phone = await device(390)
  await login(phone, 'alice', false)
  await expect(tickets(phone)).toHaveCount(5)
  await phone.locator('.sheet-destinations').evaluate(el => el.scrollIntoView({ block: 'start' }))
  await shot(phone, 'phone')
  await button(phone, '编辑第2注').click()
  await dialog(phone).getByRole('textbox').fill('01 02 03 04 05 06 + 07')
  await button(desk, '编辑第2注').click()
  const edited = ['01', '08', '12', '17', '26', '33', '04']
  await dialog(desk).getByRole('textbox').fill('01 08 12 17 26 33 + 04')
  await button(desk, '保存修改').click()
  await expect(desk.getByTestId('ticket-entry').nth(1).locator('.ball')).toHaveText(edited)
  await button(desk, '关闭').click()
  await desk.locator('.sheet-destinations').evaluate(el => el.scrollIntoView({ block: 'start' }))
  await shot(desk, 'desktop')
  const expected = await tickets(desk).locator('.ball').allTextContents()
  expect(expected).toHaveLength(35)

  // Reloading a newer version must also discard the obsolete editing form.
  await button(phone, '保存修改').click()
  await expect(dialog(phone).getByTestId('account-warning')).toContainText('其他设备')
  await button(dialog(phone), '载入最新号码单').click()
  await expect(dialog(phone).getByRole('textbox')).toHaveCount(0)
  await expect(phone.getByTestId('ticket-entry').nth(1).locator('.ball')).toHaveText(edited)
  await button(phone, '关闭').click()
  await expect(tickets(phone).locator('.ball')).toHaveText(expected)
  await checkReconnect(desk, phone, shot)

  // The second device keeps a complete unconfirmed candidate on the old issue.
  await button(phone, '随机一注').click()
  const candidate = await draft(phone).allTextContents()
  expect(candidate).toHaveLength(7)
  await synced(phone)
  await phone.getByTestId('account-history').click()
  await expect(phone.getByTestId('account-history-empty')).toBeVisible()
  await button(phone, '关闭').click()
  await button(desk, '本机号码单').click()
  await button(desk, '清空选号').click()
  await row(desk).locator('[data-ball="red-7"]').click()
  await expect(draft(desk)).toHaveText(['07'])
  await expect(desk.getByTestId('book-status')).toContainText('已保存')
  await button(desk, '账号号码单').click()
  await ready(desk)
  const late = desk.waitForResponse(r => r.request().method() === 'DELETE' && r.url().includes('/picks/'))
  await fixture('queue-cutoff')
  await button(desk, '移除第1注').click()
  const refused = await late
  expect(refused.status()).toBe(409)
  expect((await refused.json()).error.code).toBe('ISSUE_CLOSED')
  await refresh(phone, '2026143')
  await expect(tickets(phone)).toHaveCount(0)
  await phone.getByTestId('older-drafts').click()
  await expect(phone.getByTestId('account-draft')).toContainText(candidate.slice(0, 6).join(' '))
  await button(phone, '关闭').click()
  await checkArchive(phone, first, shot)
  await row(phone).locator('[data-ball="red-9"]').click()
  await phone.getByTestId('account-history').click()
  await expect(phone.getByTestId('account-history-issue')).toHaveCount(1)
  await phone.getByTestId('account-history-issue').click()
  await expect(phone.getByTestId('account-history-ticket').locator('.ball')).toHaveText(expected)
  await expect(dialog(phone)).toContainText('只读')
  await expect(dialog(phone)).toContainText('等待开奖')
  await expect(dialog(phone).getByRole('button', { name: /移除|编辑/ })).toHaveCount(0)
  await shot(phone, 'history')
  await button(dialog(phone), '保存图片').click()
  await expect(dialog(phone)).toHaveAccessibleName('图片预览')
  await expect(dialog(phone).locator('img')).toBeVisible()
  await button(dialog(phone), '返回号码单').click()
  await phone.setViewportSize({ width: 320, height: 640 })
  await shot(phone, 'narrow-history')
  await button(phone, '关闭').click()
  await expect(draft(phone)).toHaveText(['09'])
  await synced(phone)
  await phone.locator('.sheet-destinations').evaluate(el => el.scrollIntoView({ block: 'start' }))
  await shot(phone, 'narrow')
  await logout(phone)
  await login(phone, 'anna', true) // Same masked email, different account.
  await expect(draft(phone)).toHaveCount(0)
  await expect(phone.getByTestId('older-drafts')).toHaveCount(0)
  await button(phone, '常用号码').click()
  await expect(phone.getByTestId('favorite-entry')).toHaveCount(0)
  await button(phone, '关闭').click()
  await phone.getByTestId('account-history').click()
  await expect(phone.getByTestId('account-history-empty')).toBeVisible()
  await button(phone, '关闭').click()
  await logout(phone)
  await refresh(desk, '2026143')
  await desk.getByTestId('past-open').click()
  await expect(desk.getByTestId('past-ticket').locator('.ball')).toHaveText(original)
  await expect(desk.getByTestId('past-draft').locator('.ball')).toHaveText(['07'])
  await button(desk, '关闭').click()
  // A temporarily unavailable schedule must not hide synced favorites or
  // archived analyses, nor expose a previous account's picks after logout.
  let paused = true
  await desk.route(/\/api\/v1\/(state|draws)(\?|$)/, async route => {
    if (!paused) return route.continue()
    const response = await route.fetch()
    const body = await response.json()
    if ('current_issue' in body) body.current_issue = null
    if ('current_code' in body) body.current_code = null
    await route.fulfill({ response, json: body })
  })
  await desk.reload()
  await expect(desk.getByTestId('account-history')).toBeVisible()
  await expect(desk.getByText(/下期安排待核实/)).toBeVisible()
  await button(desk, '分析记录').click()
  await expect(desk.getByTestId('analysis-record')).toHaveCount(2)
  await button(desk, '关闭').click()
  // The replica already has the new issue's draft when the picker mounts.
  paused = false
  await desk.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(row(desk)).toHaveAttribute('data-code', '2026143')
  await expect(draft(desk)).toHaveText(['09'])
  paused = true
  await desk.reload()
  await expect(desk.getByTestId('account-history')).toBeVisible()
  await expect(desk.getByTestId('trial-row')).toBeVisible()
  await button(desk, '常用号码').click()
  await expect(desk.getByTestId('favorite-entry').locator('.ball')).toHaveText(first)
  await button(desk, '使用收藏第1组').click()
  const temporary = desk.getByTestId('trial-row').locator('[aria-pressed=true] .digit')
  await expect(temporary).toHaveText(first)
  await button(desk, '标记工具').click()
  await desk.locator('[data-code="2026141"] [data-ball=red-5]').click()
  await expect(desk.getByTestId('mark-circle')).toHaveCount(1)
  await button(desk, '完成标记').click()
  await logout(desk)
  await expect(desk.getByTestId('trial-row')).toBeVisible()
  await expect(temporary).toHaveCount(0)
  await expect(desk.getByTestId('mark-circle')).toHaveCount(0)
}

try {
  await checks[suite]({ device, signIn, login, logout, ready, fixture, shot, refresh })
  expect(errors).toEqual([])
  process.stdout.write('done\n')
} finally {
  lines.close()
  await browser.close()
}
