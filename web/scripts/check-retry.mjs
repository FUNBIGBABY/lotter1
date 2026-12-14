// A27. The trial server and both browser contexts are disposable and loopback-only.
import { expect } from '@playwright/test'
import { addGuestData, checkEmptyAccount, localRecords, openFromAccount } from './check-imports.mjs'
import { pull, synced } from './check-sync.mjs'

const button = (root, name) => root.getByRole('button', { name, exact: true })
const modal = p => p.getByRole('dialog', { name: '导入本机记录' })
const row = p => p.getByTestId('pick-row')
const draft = p => row(p).locator('[aria-pressed=true] .digit')
const ticket = p => p.getByTestId('saved-ticket').locator('.ball')
const isImport = req => req.method() === 'POST' && new URL(req.url()).pathname === '/api/v1/me/imports'
const hasRecovery = p => p.evaluate(() => !!sessionStorage.getItem('shicai-import-v1'))

export async function interrupt(p, reachedServer) {
  const dialog = modal(p)
  await expect(dialog).toContainText('1 期 · 2 个标记')
  await expect(button(dialog, '重试原导入')).toHaveCount(0)
  for (const name of ['选号记录', '常用号码', '走势图标记']) {
    await dialog.getByRole('checkbox', { name }).check()
  }
  let accepted
  await p.route('**/me/imports', async route => {
    if (reachedServer) {
      const response = await route.fetch()
      expect(response.status()).toBe(200)
      accepted = await response.json()
    }
    await route.abort('failed')
  }, { times: 1 })
  const first = p.waitForRequest(isImport)
  await button(dialog, '确认导入').click()
  const request = await first
  await expect(button(dialog, '重试原导入')).toBeEnabled()
  await expect(dialog.getByTestId('import-item')).toHaveCount(0)
  const batch = request.postDataJSON()
  expect(batch.picks).toHaveLength(1)
  expect(batch.drafts).toMatchObject([{ mode: 'primary', issue: '2026142' }])
  expect(batch.favorites).toMatchObject([{ value: { name: '这台手机' } }])
  expect(batch.analyses[0].value.marks).toHaveLength(2)
  // No plaintext recovery copy of the account payload or its identifiers.
  await expect.poll(() => hasRecovery(p)).toBe(true)
  const leaked = await p.evaluate(values => {
    const saved = JSON.stringify([localStorage, sessionStorage])
    return values.some(value => saved.includes(value))
  }, [batch.request_id, batch.source_id, '这台手机'])
  expect(leaked).toBe(false)
  if (reachedServer) expect(accepted).toMatchObject({ replayed: false, imported: 5, skipped: 0 })
  return { accepted, batch, raw: request.postData() }
}

async function retry(p, { accepted, batch, raw }, shot) {
  const dialog = modal(p)
  const pending = p.waitForResponse(r => isImport(r.request()))
  await button(dialog, '重试原导入').click()
  const response = await pending
  expect(response.status()).toBe(200)
  expect(response.request().postData()).toBe(raw)
  const result = await response.json()
  const imported = accepted ? 5 : 3
  expect(result).toMatchObject({
    operation_id: batch.request_id, replayed: !!accepted, imported, skipped: 5 - imported,
    items: [
      { kind: 'pick', local_id: batch.picks[0].id, status: accepted ? 'imported' : 'closed' },
      { kind: 'draft', local_id: batch.drafts[0].id, status: accepted ? 'imported' : 'closed' },
      { kind: 'favorite', local_id: batch.favorites[0].id, status: 'imported' },
      ...batch.analyses[0].value.marks.map(mark => ({ kind: 'mark', local_id: mark.id, status: 'imported' })),
    ],
  })
  if (accepted) {
    expect(result.request_id).not.toBe(accepted.request_id)
    expect(result).toEqual({ ...accepted, request_id: result.request_id, replayed: true })
  }
  await expect(dialog).toContainText('已导入 ' + imported + ' 项')
  await expect(dialog.getByTestId('import-item')).toHaveCount(5)
  for (const { kind, status } of result.items) {
    await expect(dialog.locator('[data-testid=import-item][data-kind=' + kind + '][data-status=' + status + ']'))
      .toHaveCount(kind === 'mark' ? 2 : 1)
  }
  await shot(p, accepted ? 'replayed' : 'closed')
  await button(dialog, '完成').click()
  await expect.poll(() => hasRecovery(p)).toBe(false)
  await openFromAccount(p, '上次导入结果')
  const last = p.getByRole('dialog', { name: '上次导入结果' })
  await expect(last.getByTestId('import-item')).toHaveCount(5)
  if (!accepted) {
    await last.getByRole('checkbox', { name: '只看未新增的记录' }).check()
    await expect(last.getByTestId('import-item')).toHaveCount(2)
    await expect(last.getByText('原期已截止，未补录')).toHaveCount(2)
  }
  await button(last, '完成').click()
}

async function checkAccount(p, numbers, closed = false) {
  await synced(p)
  await expect(ticket(p)).toHaveText(closed ? [] : numbers)
  await expect(draft(p)).toHaveText(closed ? [] : ['03'])
  await expect(p.getByTestId('older-drafts')).toHaveCount(0)
  await button(p, '常用号码').click()
  await expect(p.getByTestId('favorite-entry')).toHaveCount(1)
  await expect(p.getByTestId('favorite-entry').locator('.ball')).toHaveText(numbers)
  await button(p, '关闭').click()
  if (closed) {
    await p.getByTestId('account-history').click()
    await expect(p.getByTestId('account-history-empty')).toBeVisible()
    await button(p, '关闭').click()
    await button(p, '分析记录').click()
    await expect(p.getByTestId('analysis-record')).toHaveCount(1)
    await expect(p.getByTestId('analysis-record')).toHaveAttribute('data-target', '2026142')
    await p.getByTestId('analysis-record').click()
    await expect(p.getByTestId('analysis-view')).toBeVisible()
  } else {
    await expect(row(p).locator('[data-ball=red-3]')).toHaveAttribute('data-locked', 'true')
    await expect(row(p).locator('[data-ball=red-11]')).toHaveAttribute('data-excluded', 'true')
  }
  await expect(p.getByTestId('mark-circle')).toHaveCount(1)
  await expect(p.getByTestId('mark-line')).toHaveCount(1)
  if (closed) await button(p, '关闭').click()
  await button(p, '我的账号').click()
  await expect(p.getByRole('dialog')).toContainText('记忆未开启')
  await button(p, '关闭').click()
}

export async function checkRetry({ device, signIn, login, logout, ready, fixture, shot }) {
  const phone = await device(390)
  const desk = await device(1366)
  const attempts = []
  phone.on('request', req => { if (isImport(req)) attempts.push(req.postData()) })
  await addGuestData(phone, { line: true })
  const numbers = await ticket(phone).allTextContents()
  const original = await localRecords(phone)

  // Sign out with an unresolved operation. Another account must not inherit it,
  // even when both email addresses have the same masked representation.
  await signIn(phone, 'anna', true)
  const discarded = await interrupt(phone, false)
  const reset = button(modal(phone), '放弃重试，重新预览')
  phone.once('dialog', prompt => prompt.dismiss())
  await reset.click()
  await expect(button(modal(phone), '重试原导入')).toBeEnabled()
  expect(await hasRecovery(phone)).toBe(true)
  phone.once('dialog', prompt => prompt.accept())
  await reset.click()
  await expect(modal(phone).getByRole('checkbox', { checked: false })).toHaveCount(3)
  await expect(button(modal(phone), '确认导入')).toBeDisabled()
  expect(await hasRecovery(phone)).toBe(false)
  const abandoned = await interrupt(phone, false)
  expect(abandoned.batch.request_id).not.toBe(discarded.batch.request_id)
  await button(modal(phone), '稍后处理').click()
  await logout(phone)
  await expect.poll(() => hasRecovery(phone)).toBe(false)
  expect(attempts).toEqual([discarded.raw, abandoned.raw])
  attempts.length = 0

  // The first response disappears after commit. Reload must not submit anything.
  await signIn(phone, 'alice', true)
  const lost = await interrupt(phone, true)
  expect(lost.batch.request_id).not.toBe(abandoned.batch.request_id)
  await shot(phone, 'interrupted')
  await button(modal(phone), '稍后处理').click()
  await phone.reload()
  await openFromAccount(phone, '导入本机记录')
  await expect(button(modal(phone), '重试原导入')).toBeEnabled()
  expect(attempts).toEqual([lost.raw])
  await retry(phone, lost, shot)
  await ready(phone)
  await checkAccount(phone, numbers)
  await fixture('resend')
  await login(desk, 'alice', false)
  for (let i = 0; i < 2; i++) {
    await pull(desk)
    await checkAccount(desk, numbers)
  }
  await logout(phone)
  await logout(desk)
  expect(await localRecords(phone)).toEqual(original)
  await expect(desk.locator('body')).not.toContainText('这台手机')

  // Same masked address and browser source, different account. This time the
  // request never reaches PostgreSQL until the original issue has closed.
  await fixture('resend')
  await login(desk, 'anna', false)
  await checkEmptyAccount(desk)
  await fixture('resend')
  await signIn(phone, 'anna', false)
  const unsent = await interrupt(phone, false)
  expect(unsent.batch.source_id).toBe(lost.batch.source_id)
  expect(unsent.batch.request_id).not.toBe(lost.batch.request_id)
  await button(modal(phone), '稍后处理').click()
  await fixture('cutoff')
  await phone.setViewportSize({ width: 320, height: 640 })
  await phone.reload()
  await expect(row(phone)).toHaveAttribute('data-code', '2026143')
  await openFromAccount(phone, '导入本机记录')
  await expect(button(modal(phone), '重试原导入')).toBeEnabled()
  expect(attempts).toEqual([lost.raw, lost.raw, unsent.raw])
  await retry(phone, unsent, shot)
  await desk.reload()
  await expect(row(desk)).toHaveAttribute('data-code', '2026143')
  await checkAccount(desk, numbers, true)
  await checkAccount(phone, numbers, true)
  expect(attempts).toEqual([lost.raw, lost.raw, unsent.raw, unsent.raw])
  await logout(phone)
  await logout(desk)
  expect(await localRecords(phone)).toEqual(original)
}
