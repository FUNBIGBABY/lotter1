// U09. Only the private test pipe changes the account stage. Both browsers
// keep the same origin, guest stores and session cookies throughout the run.
import { expect } from '@playwright/test'
import { addGuestData, checkEmptyAccount, localRecords, openFromAccount } from './check-imports.mjs'
import { pull, synced } from './check-sync.mjs'

const button = (p, name) => p.getByRole('button', { name, exact: true })
const dialog = p => p.getByRole('dialog')
const stage = p => p.getByTestId('account-stage')
const row = p => p.getByTestId('pick-row')
const draft = p => row(p).locator('[aria-pressed=true] .digit')
const ticket = p => p.getByTestId('saved-ticket').locator('.ball')
const marks = p => p.getByTestId('mark-circle')
const favorites = p => p.getByTestId('favorite-entry')
const privateName = '仅账号可见'
const pending = p => p.evaluate(() => !!sessionStorage.getItem('shicai-pending-v1'))
const sessionRead = r => r.request().method() === 'GET' && r.url().endsWith('/session')
const draftWrite = r => r.method() === 'PUT' && r.url().endsWith('/me/drafts/2026142')

async function recheck(p, expected) {
  const result = p.waitForResponse(sessionRead)
  await p.evaluate(() => window.dispatchEvent(new Event('focus')))
  const session = await result
  expect((await session.json()).stage).toBe(expected)
  await expect(stage(p)).toHaveAttribute('data-stage', expected)
}

async function localOnly(p, numbers = []) {
  await expect(p.getByTestId('account-history')).toHaveCount(0)
  await expect(button(p, '账号号码单')).toHaveCount(0)
  await expect(button(p, '加入号码单')).toBeEnabled()
  await expect(ticket(p)).toHaveText(numbers)
  await expect(draft(p)).toHaveText(numbers.length ? ['03'] : [])
  await expect(marks(p)).toHaveCount(numbers.length ? 1 : 0)
  if (numbers.length) {
    await expect(row(p).locator('[data-ball=red-3]')).toHaveAttribute('data-locked', 'true')
    await expect(row(p).locator('[data-ball=red-11]')).toHaveAttribute('data-excluded', 'true')
  }
  await button(p, '常用号码').click()
  await expect(favorites(p)).toHaveCount(numbers.length ? 1 : 0)
  if (numbers.length) await expect(favorites(p)).toContainText('这台手机')
  await expect(p.locator('body')).not.toContainText(privateName)
  await button(dialog(p), '关闭').click()
}

async function importOnly(p, shot) {
  await expect(dialog(p)).toHaveCount(0)
  await openFromAccount(p, '导入本机记录')
  await expect(button(dialog(p), '确认导入')).toBeDisabled()
  for (const name of ['选号记录', '常用号码', '走势图标记']) {
    await dialog(p).getByRole('checkbox', { name }).check()
  }
  await shot(p, 'import')
  const result = p.waitForResponse(r => r.url().endsWith('/me/imports'))
  await button(dialog(p), '确认导入').click()
  const response = await result
  expect(response.status()).toBe(200)
  expect(await response.json()).toMatchObject({ imported: 4, skipped: 0, replayed: false })
  await expect(dialog(p).getByTestId('import-item')).toHaveCount(4)
  await button(dialog(p), '完成').click()
}

async function createPrivateRecords(p, guest, fixture) {
  await expect(ticket(p)).toHaveText(guest)
  await expect(draft(p)).toHaveText(['03'])
  await expect(marks(p)).toHaveCount(1)
  // A different blue number guarantees the second ticket isn't a duplicate.
  await row(p).locator('[data-ball=blue-' + (Number(guest[6]) % 16 + 1) + ']').click()
  await synced(p)
  await button(p, '随机补齐').click()
  await synced(p)
  const numbers = await draft(p).allTextContents()
  expect(numbers).toHaveLength(7)
  // Lose a committed response, then suspend the workspace. On return the
  // original operation must be available without automatically resending it.
  const writes = []
  p.on('request', request => {
    if (request.url().endsWith('/me/issues/2026142/picks')) writes.push(request.postData())
  })
  await p.route('**/me/issues/2026142/picks', async route => {
    expect((await route.fetch()).ok()).toBe(true)
    await route.abort('failed')
  }, { times: 1 })
  await button(p, '加入账号号码单').click()
  await expect(button(p, '重试原操作')).toBeVisible()
  await fixture('login')
  await recheck(p, 'login')
  await localOnly(p)
  await fixture('write')
  await recheck(p, 'write')
  await expect(button(p, '重试原操作')).toBeVisible()
  expect(writes).toHaveLength(1)
  await button(p, '重试原操作').click()
  await expect(button(p, '重试原操作')).toHaveCount(0)
  expect(writes).toEqual([writes[0], writes[0]])
  await expect(ticket(p)).toHaveText([...guest, ...numbers])
  await button(p, '收藏第2注').click()
  await dialog(p).getByLabel('收藏名称').fill(privateName)
  await button(p, '保存收藏').click()
  await expect(favorites(p)).toHaveCount(2)
  await synced(p)
  await button(dialog(p), '关闭').click()
  await button(p, '标记工具').click()
  await p.locator('[data-code="2026139"] [data-ball=red-8]').click()
  await expect(marks(p)).toHaveCount(2)
  await synced(p)
  await button(p, '完成标记').click()
  await row(p).locator('[data-ball=red-7]').click()
  await expect(draft(p)).toHaveText(['07'])
  await synced(p)
  return [...guest, ...numbers]
}

async function accountRecords(p, all, reds) {
  await pull(p)
  await expect(ticket(p)).toHaveText(all)
  await expect(draft(p)).toHaveText(reds)
  await expect(marks(p)).toHaveCount(2)
  await button(p, '常用号码').click()
  await expect(favorites(p)).toHaveCount(2)
  await expect(favorites(p).filter({ hasText: privateName }).locator('.ball')).toHaveText(all.slice(7))
  await button(dialog(p), '关闭').click()
}

async function interruptDraft(p) {
  await p.route('**/me/drafts/2026142', route => route.abort('failed'), { times: 1 })
  const attempt = p.waitForRequest(draftWrite)
  await row(p).locator('[data-ball=red-19]').click()
  const original = await attempt
  await expect(draft(p)).toHaveText(['07', '19'])
  await expect(p.getByTestId('sync-offline')).toContainText('本机')
  await expect.poll(() => pending(p)).toBe(true)
  const leaked = await p.evaluate(values => {
    const saved = JSON.stringify([localStorage, sessionStorage])
    return values.some(value => saved.includes(value))
  }, [original.postDataJSON().request_id, original.headers()['x-csrf-token'], privateName])
  expect(leaked).toBe(false)
  return original
}

// No open issue. The temporary picker can contain a copy of a private
// favorite, so it must not travel through the anonymous replay bookmark.
async function startPrivateReplay(phone, numbers) {
  const tab = await phone.context().newPage()
  await tab.route(/\/api\/v1\/(state|draws)(\?|$)/, async route => {
    const response = await route.fetch()
    const json = await response.json()
    if ('current_issue' in json) json.current_issue = null
    if ('current_code' in json) json.current_code = null
    await route.fulfill({ response, json })
  })
  await tab.goto(phone.url())
  const trial = tab.getByTestId('trial-row')
  const selected = trial.locator('[aria-pressed=true] .digit')
  await expect(trial).toBeVisible()
  await expect(tab.getByTestId('account-history')).toBeVisible()
  await button(tab, '常用号码').click()
  await favorites(tab).filter({ hasText: privateName }).getByRole('button', { name: /使用收藏/ }).click()
  await expect(selected).toHaveText(numbers)
  await button(tab, '标记工具').click()
  await tab.locator('[data-code="2026139"] [data-ball=red-8]').click()
  await button(tab, '完成标记').click()
  await expect(marks(tab)).toHaveCount(1)
  await button(tab, '历史回放').click()
  await tab.getByLabel('目标期').selectOption('2026141')
  for (const accept of [false, true]) {
    let prompted = false
    tab.once('dialog', prompt => {
      prompted = prompt.type() === 'confirm'
      return accept ? prompt.accept() : prompt.dismiss()
    })
    await button(tab, '开始回放').click()
    expect(prompted).toBe(true)
    if (!accept) {
      await expect(selected).toHaveText(numbers)
      await expect(marks(tab)).toHaveCount(1)
    }
  }
  await expect(row(tab)).toHaveAttribute('data-code', '2026141')
  await expect(draft(tab)).toHaveCount(0)
  await expect(marks(tab)).toHaveCount(0)
  await expect(stage(tab)).toHaveCount(0)
  return async () => {
    await button(tab, '退出回放').click()
    await expect(stage(tab)).toHaveAttribute('data-stage', 'off')
    await expect(trial).toBeVisible()
    await expect(selected).toHaveCount(0)
    await expect(marks(tab)).toHaveCount(0)
    await expect(tab.getByTestId('account-history')).toHaveCount(0)
    await tab.close()
  }
}

export async function checkRollout({ device, signIn, login, logout, fixture, ready, shot }) {
  const phone = await device(390)
  const requests = []
  phone.on('request', r => {
    const { pathname } = new URL(r.url())
    if (pathname.startsWith('/api/v1/me/')) requests.push(r.method() + ' ' + pathname)
  })
  await expect(stage(phone)).toHaveAccessibleName('账号已暂停')
  await expect(stage(phone)).toHaveAttribute('data-stage', 'off')
  await addGuestData(phone)
  const guest = await ticket(phone).allTextContents()
  const original = await localRecords(phone)
  await fixture('login')
  await recheck(phone, 'login')
  await signIn(phone, 'alice', true)
  await button(phone, '我的账号').click()
  await expect(dialog(phone)).toContainText('a***@example.invalid')
  await expect(button(dialog(phone), '导入本机记录')).toHaveCount(0)
  await shot(phone, 'login')
  await button(dialog(phone), '关闭').click()
  await localOnly(phone, guest)
  expect(requests).toEqual([])

  await fixture('import')
  await recheck(phone, 'import')
  await importOnly(phone, shot)
  await localOnly(phone, guest)
  expect(requests.filter(item => !item.startsWith('GET '))).toEqual(['POST /api/v1/me/imports'])
  expect(await localRecords(phone)).toEqual(original)

  await fixture('write')
  await recheck(phone, 'write')
  await ready(phone)
  await fixture('resend')
  const desk = await device(1366)
  await login(desk, 'alice', false)
  const all = await createPrivateRecords(desk, guest, fixture)
  await accountRecords(phone, all, ['07'])
  const failed = await interruptDraft(phone)
  await button(desk, '常用号码').click()
  await expect(dialog(desk)).toContainText(privateName)
  await fixture('login')
  await recheck(phone, 'login')
  await recheck(desk, 'login')
  await expect(desk.locator('body')).not.toContainText(privateName)
  if (await dialog(desk).isVisible()) await button(dialog(desk), '关闭').click()
  requests.length = 0
  await localOnly(phone, guest)
  await localOnly(desk)
  expect(await pending(phone)).toBe(true)
  await fixture('off')
  await recheck(phone, 'off')
  await recheck(desk, 'off')
  await phone.setViewportSize({ width: 320, height: 640 })
  await phone.reload()
  await expect(stage(phone)).toHaveAttribute('data-stage', 'off')
  await localOnly(phone, guest)
  await stage(phone).click()
  await expect(dialog(phone)).not.toContainText('@example.invalid')
  await shot(phone, 'paused')
  await button(dialog(phone), '关闭').click()
  expect(await pending(phone)).toBe(true)
  expect(await localRecords(phone)).toEqual(original)
  expect(requests).toEqual([])

  // The resumed tab must first revalidate its session. Retry the same saved
  // operation, including its idempotency key, once and only once.
  const order = []
  phone.on('response', r => { if (sessionRead(r)) order.push('session') })
  phone.on('request', r => { if (draftWrite(r)) order.push('write') })
  const resumed = phone.waitForResponse(r => draftWrite(r.request()))
  await fixture('write')
  await recheck(phone, 'write')
  const receipt = await resumed
  expect(receipt.status()).toBe(200)
  expect(receipt.request().postData()).toBe(failed.postData())
  expect(receipt.request().headers()['x-csrf-token'] === failed.headers()['x-csrf-token']).toBe(true)
  await expect.poll(() => pending(phone)).toBe(false)
  await recheck(desk, 'write')
  for (const p of [phone, desk]) {
    await ready(p)
    await accountRecords(p, all, ['07', '19'])
  }
  expect(order[0]).toBe('session')
  expect(order.filter(item => item === 'write')).toHaveLength(1)
  await shot(desk, 'restored')
  const returnToGuest = await startPrivateReplay(phone, all.slice(7))

  // A stale page must recheck the session immediately on ACCOUNT_PAUSED,
  // even if it never lost focus. Signing out is always allowed.
  await fixture('off')
  const refused = desk.waitForResponse(r => r.status() === 503 && r.url().includes('/me/'))
  await button(desk, '刷新账号号码单').click()
  const denial = await refused
  expect((await denial.json()).error.code).toBe('ACCOUNT_PAUSED')
  await expect(stage(desk)).toHaveAttribute('data-stage', 'off')
  await returnToGuest()
  await recheck(phone, 'off')
  await stage(desk).click()
  const ended = desk.waitForResponse(r => r.request().method() === 'DELETE' && r.url().endsWith('/session'))
  await button(dialog(desk), '退出登录').click()
  expect((await ended).status()).toBe(200)
  await localOnly(desk)

  // Reopening writes cannot restore the ended session, or expose Alice's
  // private records to a different account with the same masked address.
  await fixture('write')
  await recheck(desk, 'write')
  await expect(button(desk, '登录')).toBeVisible()
  await recheck(phone, 'write')
  await ready(phone)
  await logout(phone)
  await localOnly(phone, guest)
  await signIn(phone, 'anna', true)
  await button(dialog(phone), '暂不导入').click()
  await button(phone, '账号号码单').click()
  await ready(phone)
  await checkEmptyAccount(phone)
  await logout(phone)
  await localOnly(phone, guest)
  expect(await localRecords(phone)).toEqual(original)
}
