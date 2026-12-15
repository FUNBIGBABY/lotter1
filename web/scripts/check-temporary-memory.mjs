// A30 and A31. All grants, suggestions and account changes use the real trial service.
import { expect } from '@playwright/test'
import { checkTemporaryStrategies } from './check-strategies.mjs'

const button = (root, name) => root.getByRole('button', { name, exact: true })
const dialog = (p, name) => p.getByRole('dialog', { name, exact: true })
const chat = p => dialog(p, '拾彩选号助手')
const panel = p => dialog(p, '偏好记忆')
const account = p => panel(p).getByRole('switch', { name: '长期偏好记忆' })
const toggle = p => chat(p).getByRole('switch', { name: '本次使用已有偏好' })
const cards = p => chat(p).locator('.chat-reply:has(.numbers)')
const input = p => chat(p).getByRole('textbox', { name: '输入选号指令' })
const open = p => button(p, '选号助手').click()
const close = p => button(chat(p), '关闭助手').click()
const back = p => button(panel(p), '返回选号助手').click()
const end = p => button(chat(p), '结束临时对话').click()
const root = '/api/v1/me/conversations/'
const grantPath = root + 'temporary-memory'
const keep = { color: 'red', num: 16, choice: 'keep' }

function observe(p, turns, writes) {
  const calls = []
  p.on('request', request => {
    const path = new URL(request.url()).pathname
    if (path === root + 'suggest') turns.push(request.postDataJSON())
    if (path === grantPath || path === '/api/v1/me/preferences') calls.push(request.method())
    if (path === '/api/v1/me/preferences' && request.method() !== 'GET') writes.push(request.postDataJSON())
  })
  return calls
}

async function ordinary(p) {
  await button(chat(p), '查看我的偏好').click()
  await expect(account(p)).toBeEnabled()
  await expect(panel(p).getByTestId('preferences').getByRole('button')).toHaveText(['16保留红球'])
}

async function off(p) {
  await expect(toggle(p)).toHaveAttribute('aria-checked', 'false')
  await expect(button(chat(p), '按我的偏好')).toHaveCount(0)
  await expect(button(chat(p), '查看我的偏好')).toHaveCount(0)
  await expect(chat(p)).not.toContainText('保留红球 16')
}

async function start(p) {
  await button(chat(p), '临时对话').click()
  await off(p)
  await expect(cards(p)).toHaveCount(0)
}

async function grantRequest(p, method, click) {
  const [reply] = await Promise.all([
    p.waitForResponse(r => r.url().endsWith(grantPath) && r.request().method() === method),
    click(),
  ])
  expect(reply.status()).toBe(200)
  return reply
}

async function enable(p, version = 2) {
  const response = await grantRequest(p, 'POST', () => toggle(p).click())
  expect(response.request().postDataJSON()).toEqual({})
  const body = await response.json()
  expect(body).toMatchObject({ enabled: true, version, items: [keep], temporary_grant: expect.any(String) })
  await expect(toggle(p)).toHaveAttribute('aria-checked', 'true')
  await expect(panel(p)).toHaveCount(0)
  expect(await chat(p).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  expect(await p.evaluate(id => JSON.stringify([localStorage, sessionStorage]).includes(id),
    body.temporary_grant)).toBe(false)
  return body.temporary_grant
}

async function inspect(p, grant) {
  const reply = await grantRequest(p, 'POST', () => button(chat(p), '查看我的偏好').click())
  expect(reply.request().postDataJSON()).toEqual({ temporary_grant: grant })
  await expect(chat(p)).toContainText('保留红球 16')
  await expect(panel(p)).toHaveCount(0)
}

async function refused(p) {
  await toggle(p).click()
  await expect(chat(p)).toContainText('请先在普通对话开启长期偏好记忆')
  await off(p)
}

async function withoutMemory(p, turns, count) {
  await button(chat(p), '另选一组').click()
  await expect(cards(p)).toHaveCount(count)
  await expect(cards(p).locator('.memory-used')).toHaveCount(0)
  expect(turns.at(-1)).not.toHaveProperty('memory_version')
  expect(turns.at(-1)).not.toHaveProperty('temporary_grant')
}

async function readOnly(p, turns, grant, shot) {
  await inspect(p, grant)
  await button(chat(p), '按我的偏好').click()
  await expect(cards(p)).toHaveCount(2)
  await expect(cards(p).last().locator('.memory-used')).toContainText('保留红球 16')
  await input(p).fill('以后都保留 08')
  await button(chat(p), '发送指令').click()
  await expect(input(p)).toHaveValue('保留 08')
  await expect(chat(p)).toContainText('临时对话不会修改长期偏好')
  expect(turns).toHaveLength(2)
  await button(chat(p), '发送指令').click()
  await expect(cards(p)).toHaveCount(3)
  for (const body of turns.slice(1)) expect(body).toMatchObject({ memory_version: 2, temporary_grant: grant })
  expect(turns[2].suggestion.draft.pick.reds).toEqual([8])
  const ticket = await cards(p).last().locator('.ball').allTextContents()
  expect(ticket.slice(0, 6)).toEqual(expect.arrayContaining(['08', '16']))
  await shot(p, 'phone-read-only')
  await button(cards(p).last(), '放到图上').click()
  await expect(p.getByTestId('candidate-row')).toHaveCount(2)
  await open(p)
  await expect(toggle(p)).toHaveAttribute('aria-checked', 'true')
}

// The service has finished and charged this turn. Withhold only the network delivery.
async function revokeInFlight(p, grant) {
  let status, release, finished
  const held = new Promise(resolve => { release = resolve })
  const delivered = new Promise(resolve => { finished = resolve })
  await p.route('**/me/conversations/suggest', async route => {
    const response = await route.fetch()
    status = response.status()
    await held
    await route.fulfill({ response }).catch(() => {})
    finished()
  }, { times: 1 })
  try {
    await button(chat(p), '另选一组').click()
    await expect.poll(() => status).toBe(200)
    const reply = await grantRequest(p, 'DELETE', () => toggle(p).click())
    expect(reply.request().postDataJSON()).toEqual({ temporary_grant: grant })
    await off(p)
  } finally {
    release()
  }
  await delivered
  await expect(cards(p)).toHaveCount(1)
  await expect(chat(p).locator('.strategy-card')).toHaveCount(0)
  await expect(p.getByTestId('candidate-row')).toHaveCount(0)
}

// An opt-in may reach the server even when the old chat is already gone.
// Release its response only after opening a new temporary chat.
async function lateOptIn(p) {
  let token, release
  const hold = new Promise(resolve => { release = resolve })
  await p.route('**/me/conversations/temporary-memory', async route => {
    const response = await route.fetch()
    token = (await response.json()).temporary_grant
    await hold
    await route.fulfill({ response })
  }, { times: 1 })
  await toggle(p).click()
  try {
    await expect.poll(() => token).toBeTruthy()
    await end(p)
    await start(p)
  } finally {
    release()
  }
  const response = await p.waitForResponse(r => r.url().endsWith(grantPath) && r.request().method() === 'DELETE'
    && r.request().postDataJSON().temporary_grant === token)
  expect(response.status()).toBe(200)
  await off(p)
}

export async function checkTemporaryMemory({ device, login, logout, fixture, shot }) {
  const turns = [], writes = []
  const desk = await device(1366)
  observe(desk, turns, writes)
  await login(desk, 'alice', true)
  await open(desk)
  await button(chat(desk), '偏好记忆').click()
  await account(desk).click()
  await panel(desk).getByLabel('偏好号码', { exact: true }).fill('16')
  await button(panel(desk), '保存偏好').click()
  await expect(panel(desk)).toContainText('已保存偏好')
  await back(desk)

  await fixture('resend')
  const phone = await device(360)
  const calls = observe(phone, turns, writes)
  await login(phone, 'alice', false)
  await open(phone)
  await expect(button(chat(phone), '查看我的偏好')).toBeVisible()
  const before = calls.length
  await start(phone)
  await withoutMemory(phone, turns, 1)
  await input(phone).fill('按我的偏好给我三注，比较一下')
  await button(chat(phone), '发送指令').click()
  await expect(chat(phone).locator('.chat-notice')).toContainText('本次使用已有偏好')
  await expect(chat(phone).locator('.strategy-card')).toHaveCount(0)
  expect(calls).toHaveLength(before)
  const grant = await enable(phone)
  await checkTemporaryStrategies(phone, shot)
  await readOnly(phone, turns, grant, shot)

  // Independent grants for two active logins. Revoking one must not revoke the other.
  await start(desk)
  const desktopGrant = await enable(desk)
  expect(desktopGrant).not.toBe(grant)
  await revokeInFlight(phone, grant)
  expect(turns[3].temporary_grant).toBe(grant)
  const revoked = calls.length
  await withoutMemory(phone, turns, 2)
  expect(calls).toHaveLength(revoked)
  await shot(phone, 'phone-revoked')
  await end(phone)
  await ordinary(phone)
  await back(phone)
  await inspect(desk, desktopGrant)
  await shot(desk, 'desktop-read-only')
  await input(desk).fill('清空我的偏好')
  await button(chat(desk), '发送指令').click()
  await expect(chat(desk)).toContainText('临时对话不会修改长期偏好')
  await expect(panel(desk)).toHaveCount(0)
  const closed = await grantRequest(desk, 'DELETE', () => end(desk))
  expect(closed.request().postDataJSON()).toEqual({ temporary_grant: desktopGrant })

  // A new temporary chat needs a fresh grant. The account switch overrides it immediately.
  await start(phone)
  await lateOptIn(phone)
  const fresh = await enable(phone)
  expect(fresh).not.toBe(grant)
  await ordinary(desk)
  await account(desk).click()
  await expect(account(desk)).toHaveAttribute('aria-checked', 'false')
  await button(chat(phone), '查看我的偏好').click()
  await off(phone)
  await refused(phone)
  await shot(phone, 'phone-disabled')
  await account(desk).click()
  await expect(account(desk)).toHaveAttribute('aria-checked', 'true')
  await back(desk)
  await close(desk)
  await logout(desk)

  // Sign out with an active grant, then sign in with a different account and the same masked email.
  await end(phone)
  await ordinary(phone)
  await back(phone)
  await start(phone)
  const last = await enable(phone, 4)
  expect(last).not.toBe(fresh)
  await inspect(phone, last)
  await close(phone)
  await logout(phone)
  await login(phone, 'anna', true)
  await open(phone)
  await start(phone)
  await refused(phone)
  await end(phone)
  await close(phone)
  await logout(phone)
  expect(turns).toHaveLength(5)
  for (const body of turns) expect(body).toMatchObject({
    mode: 'temporary', conversation_id: null, base_version: 0, suggestion: { message: '' },
  })
  expect(writes).toEqual([{ base_version: 0, enabled: true }, { base_version: 1, items: [keep] },
    { base_version: 2, enabled: false }, { base_version: 3, enabled: true }])
}
