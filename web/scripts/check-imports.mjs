// Called by check-sheets.mjs in an empty, loopback-only account trial.
import { expect } from '@playwright/test'
import { pull, synced } from './check-sync.mjs'

const button = (root, name) => root.getByRole('button', { name, exact: true })
const modal = p => p.getByRole('dialog')
const preview = p => p.getByRole('dialog', { name: '导入本机记录' })
const category = (p, name) => preview(p).getByRole('checkbox', { name })
const row = p => p.getByTestId('pick-row')
const draft = p => row(p).locator('[aria-pressed=true] .digit')
const ticket = p => p.getByTestId('saved-ticket').locator('.ball')
const favorite = p => p.getByTestId('favorite-entry')
const mark = p => p.getByTestId('mark-circle')

export async function localRecords(p) {
  const { origins } = await p.context().storageState({ indexedDB: true })
  const db = origins.flatMap(site => site.indexedDB).find(db => db.name === 'shicai-api-sample')
  expect(db).toBeDefined()
  return Object.fromEntries(db.stores.map(({ name, records }) => [name, records]))
}

export async function addGuestData(p, { line = false, point = '[data-code="2026141"] [data-ball=red-5]' } = {}) {
  await button(p, '随机一注').click()
  await button(p, '加入号码单').click()
  await expect(ticket(p)).toHaveCount(7)
  await button(p, '收藏第1注').click()
  await modal(p).getByLabel('收藏名称').fill('这台手机')
  await button(p, '保存收藏').click()
  await expect(favorite(p)).toContainText('这台手机')
  await button(p, '关闭').click()
  await button(p, '锁定').click()
  await row(p).locator('[data-ball=red-3]').click()
  await button(p, '排除').click()
  await row(p).locator('[data-ball=red-11]').click()
  await button(p, '手选').click()
  await expect(p.getByTestId('book-status')).toContainText('已保存')
  await button(p, '标记工具').click()
  const source = p.locator(point)
  await source.click()
  if (line) {
    await button(p, '画线').click()
    await source.click()
    await row(p).locator('[data-ball=red-8]').click()
    await expect(p.getByTestId('mark-line')).toHaveCount(1)
  }
  await expect(p.locator('.mark-save')).toContainText('已保存到本机')
  await button(p, '完成标记').click()
}

export async function openFromAccount(p, name) {
  await button(p, '我的账号').click()
  await expect(modal(p)).toContainText('记忆未开启')
  await button(modal(p), name).click()
  await expect(modal(p)).toHaveAccessibleName(name)
}

export async function checkEmptyAccount(p) {
  await synced(p)
  await expect(draft(p)).toHaveCount(0)
  await expect(ticket(p)).toHaveCount(0)
  await expect(mark(p)).toHaveCount(0)
  await button(p, '常用号码').click()
  await expect(favorite(p)).toHaveCount(0)
  await button(p, '关闭').click()
}

async function confirm(p, imported) {
  const pending = p.waitForResponse(r => r.url().endsWith('/me/imports'))
  await button(preview(p), '确认导入').click()
  const response = await pending
  expect(response.status()).toBe(200)
  expect(await response.json()).toMatchObject({ imported, skipped: 0 })
  await expect(modal(p)).toContainText('已导入 ' + imported + ' 项')
  await button(modal(p), '完成').click()
  return response.request().postDataJSON()
}

async function checkBoth(p, numbers) {
  await synced(p)
  await expect(ticket(p)).toHaveText(numbers)
  await expect(draft(p)).toHaveText(['07'])
  await expect(p.getByTestId('older-drafts')).toHaveCount(0)
  await expect(mark(p)).toHaveCount(1)
  await button(p, '常用号码').click()
  await expect(favorite(p)).toHaveCount(1)
  await expect(favorite(p).locator('.ball')).toHaveText(numbers)
  await button(p, '关闭').click()
  await openFromAccount(p, '导入的草稿')
  const copy = p.getByTestId('imported-draft')
  await expect(copy).toHaveCount(1)
  await expect(copy).toContainText('2026142')
  await expect(copy).toContainText('红 03 / 锁定 红 03 / 排除红 11')
  await button(modal(p), '关闭').click()
}

export async function checkImports({ device, signIn, login, logout, ready, fixture, shot }) {
  const phone = await device(390)
  const writes = []
  phone.on('request', request => {
    const { pathname, search } = new URL(request.url())
    if (request.method() !== 'GET' && pathname.startsWith('/api/v1/me/')) writes.push(pathname + search)
  })
  await addGuestData(phone)
  const numbers = await ticket(phone).allTextContents()
  const original = await localRecords(phone)
  const dialog = preview(phone)
  const submit = button(dialog, '确认导入')

  // A26. Selecting categories isn't approval. Neither dismissal may change either store.
  for (const action of ['暂不导入', '关闭']) {
    const first = action === '暂不导入'
    if (!first) await fixture('resend')
    await signIn(phone, 'alice', first)
    await expect(dialog).toContainText('a***@example.invalid')
    await expect(dialog).toContainText('1 注 · 1 份草稿')
    await expect(dialog).toContainText('1 组')
    await expect(dialog).toContainText('1 期 · 1 个标记')
    await expect(submit).toBeDisabled()
    await shot(phone, 'preview')
    for (const name of ['选号记录', '常用号码', '走势图标记']) {
      const item = category(phone, name)
      await expect(item).not.toBeChecked()
      await item.check()
    }
    await expect(submit).toBeEnabled()
    await button(dialog, action).click()
    await expect(button(phone, '本机号码单')).toHaveAttribute('aria-pressed', 'true')
    await expect(draft(phone)).toHaveText(['03'])
    await expect(ticket(phone)).toHaveText(numbers)
    expect(await localRecords(phone)).toEqual(original)
    await button(phone, '账号号码单').click()
    await ready(phone)
    await checkEmptyAccount(phone)
    await logout(phone)
    expect(writes).toEqual([])
  }

  // A10. Another device independently saves an account draft on the same issue.
  await fixture('resend')
  const desk = await device(1366)
  await login(desk, 'alice', false)
  await checkEmptyAccount(desk)
  await row(desk).locator('[data-ball=red-7]').click()
  await synced(desk)

  await fixture('resend')
  await signIn(phone, 'alice', false)
  await category(phone, '选号记录').check()
  await expect(dialog.getByTestId('guest-draft')).toContainText('红 03')
  await expect(dialog.getByTestId('primary-draft')).toContainText('红 07')
  await expect(submit).toBeDisabled()
  await shot(phone, 'initial-conflict')
  // A replacement chosen against an older draft must never apply to a newer one.
  await dialog.getByRole('radio', { name: '使用本机草稿' }).check()
  await expect(submit).toBeEnabled()
  await row(desk).locator('[data-ball=red-8]').click()
  await expect(draft(desk)).toHaveText(['07', '08'])
  await synced(desk)
  await phone.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(dialog.getByRole('alert')).toContainText('重新预览')
  await expect(submit).toHaveCount(0)
  await expect(category(phone, '选号记录')).toBeDisabled()
  expect(writes).toEqual([])
  await shot(phone, 'stale')
  await row(desk).locator('[data-ball=red-8]').click()
  await expect(draft(desk)).toHaveText(['07'])
  await synced(desk)
  await button(dialog, '重新预览').click()
  await expect(category(phone, '选号记录')).not.toBeChecked()
  await expect(dialog.getByRole('radio')).toHaveCount(0)
  await expect(submit).toBeDisabled()
  await category(phone, '选号记录').check()
  await expect(dialog.getByRole('radio', { checked: true })).toHaveCount(0)
  await expect(submit).toBeDisabled()
  await category(phone, '选号记录').uncheck()
  await category(phone, '常用号码').check()
  expect(writes).toEqual([])
  const first = await confirm(phone, 1)
  expect(first).toMatchObject({ picks: [], drafts: [], analyses: [], favorites: [{ value: { name: '这台手机' } }] })
  await button(phone, '账号号码单').click()
  await ready(phone)
  await expect(ticket(phone)).toHaveCount(0)
  await expect(mark(phone)).toHaveCount(0)
  await expect(draft(phone)).toHaveText(['07'])

  await phone.setViewportSize({ width: 320, height: 640 })
  await openFromAccount(phone, '导入本机记录')
  await category(phone, '选号记录').check()
  await category(phone, '走势图标记').check()
  await expect(dialog.getByTestId('guest-draft')).toContainText('红 03')
  await expect(dialog.getByTestId('primary-draft')).toContainText('红 07')
  await expect(submit).toBeDisabled()
  for (const name of ['保留账号草稿', '使用本机草稿', '两份都保留']) {
    await dialog.getByRole('radio', { name }).check()
    await expect(submit).toBeEnabled()
  }
  await shot(phone, 'conflict')
  const second = await confirm(phone, 3)
  expect(second).toMatchObject({
    source_id: first.source_id, favorites: [], picks: [{ issue: '2026142' }],
    drafts: [{ issue: '2026142', mode: 'copy', value: { locked: { reds: [3] }, excluded: { reds: [11] } } }],
    analyses: [{ issue: '2026142', value: { marks: [{ kind: 'circle' }] } }],
  })
  expect(second.analyses[0].value).not.toHaveProperty('snapshot')
  await checkBoth(phone, numbers)
  for (let i = 0; i < 2; i++) {
    await pull(desk)
    await checkBoth(desk, numbers)
  }
  await desk.reload()
  await checkBoth(desk, numbers)
  await openFromAccount(desk, '导入的草稿')
  await expect(desk.getByTestId('imported-draft')).toBeVisible()
  await shot(desk, 'copies')
  await button(modal(desk), '关闭').click()
  await openFromAccount(phone, '导入本机记录')
  for (const name of ['选号记录', '常用号码', '走势图标记']) await expect(category(phone, name)).toBeDisabled()
  await expect(dialog).toContainText('2 项账号已有')
  await expect(submit).toBeDisabled()
  await button(dialog, '关闭').click()
  expect(writes).toEqual(['/api/v1/me/imports', '/api/v1/me/imports'])

  await logout(phone)
  await expect(draft(phone)).toHaveText(['03'])
  await expect(ticket(phone)).toHaveText(numbers)
  await expect(mark(phone)).toHaveCount(1)
  expect(await localRecords(phone)).toEqual(original)
  await logout(desk)
  await expect(draft(desk)).toHaveCount(0)
  await expect(desk.locator('body')).not.toContainText('这台手机')
  await login(desk, 'anna', true) // Same masked address as the first account.
  await checkEmptyAccount(desk)
  await openFromAccount(desk, '导入的草稿')
  await expect(modal(desk)).toContainText('还没有另存的副本')
  await expect(desk.getByTestId('imported-draft')).toHaveCount(0)
  await button(modal(desk), '关闭').click()
  await logout(desk)
}
