// Disposable account trial. Two independent accounts share a cutoff and a
// circle on the same historical ball, but each owns its own analyses.
import { expect } from '@playwright/test'
import { addGuestData, localRecords, openFromAccount } from './check-imports.mjs'
import { interrupt } from './check-retry.mjs'
import { pull, synced } from './check-sync.mjs'

const point = '[data-code="2026139"] [data-ball=red-8]'
const button = (root, name) => root.getByRole('button', { name, exact: true })
const dialog = p => p.getByRole('dialog')
const row = p => p.getByTestId('pick-row')
const history = p => p.getByTestId('account-history')
const tickets = p => p.getByTestId('account-history-ticket')
const checkbox = p => dialog(p).getByRole('checkbox', { name: '同时删除本期分析标记' })
const online = p => p.evaluate(() => window.dispatchEvent(new Event('online')))
const deleting = request => request.method() === 'DELETE' &&
  new URL(request.url()).pathname === '/api/v1/me/history/2026142'

async function prepare({ device, signIn, login, fixture }, address) {
  const phone = await device(390)
  await addGuestData(phone, { point, line: true })
  const numbers = await phone.getByTestId('saved-ticket').locator('.ball').allTextContents()
  const original = await localRecords(phone)
  await signIn(phone, address, true)
  const lost = await interrupt(phone, true)
  await button(phone, '稍后处理').click()
  await fixture('resend')
  const desk = await device(1366)
  await login(desk, address, false)
  await expect(desk.getByTestId('saved-ticket').locator('.ball')).toHaveText(numbers)
  await expect(desk.getByTestId('mark-circle')).toHaveCount(1)
  await expect(desk.getByTestId('mark-line')).toHaveCount(1)
  return { desk, phone, numbers, original, lost }
}

// Send a real add from an old tab, delaying its first delivery until after
// deletion. The browser keeps this operation separate from the import retry.
async function prepareOldTab({ desk, numbers }, ready) {
  const tab = await desk.context().newPage()
  await tab.goto(desk.url())
  await ready(tab)
  await expect(tab.getByTestId('saved-ticket').locator('.ball')).toHaveText(numbers)
  await row(tab).locator('[data-ball=blue-' + (Number(numbers[6]) % 16 + 1) + ']').click()
  await synced(tab)
  await button(tab, '随机补齐').click()
  await synced(tab)
  let raw
  await tab.route('**/me/issues/2026142/picks', route => {
    raw = route.request().postData()
    return route.abort('failed')
  }, { times: 1 })
  await button(tab, '加入账号号码单').click()
  await expect(button(tab, '重试原操作')).toBeEnabled()
  return async () => {
    await online(tab)
    await expect(tab.getByTestId('saved-ticket')).toHaveCount(0)
    const response = tab.waitForResponse(r => r.url().endsWith('/me/issues/2026142/picks'))
    await button(tab, '重试原操作').click()
    const refusal = await response
    expect(refusal.request().postData()).toBe(raw)
    expect(refusal.status()).toBe(409)
    expect((await refusal.json()).error.code).toBe('ISSUE_CLOSED')
    await tab.close()
  }
}

async function openSheet(p, numbers) {
  await history(p).click()
  const issue = p.getByTestId('account-history-issue')
  await expect(issue).toHaveCount(1)
  await expect(issue).toHaveAttribute('data-code', '2026142')
  await issue.click()
  await expect(tickets(p).locator('.ball')).toHaveText(numbers)
}

async function confirmDeletion(p, numbers, includeMarks, shot) {
  const requests = []
  p.on('request', req => { if (deleting(req)) requests.push(req.postData()) })
  // Cancellation must discard the checkbox choice and preserve all rows.
  for (const cancel of [true, false]) {
    await button(dialog(p), '删除本期选注').click()
    await expect(dialog(p)).toHaveAccessibleName('删除本期选注')
    await expect(checkbox(p)).toBeEnabled()
    await expect(checkbox(p)).not.toBeChecked()
    await expect(dialog(p)).toContainText('2026142')
    await expect(dialog(p)).toContainText(/1\s*注/)
    await expect(dialog(p)).toContainText(/2\s*个标记/)
    await expect(dialog(p)).toContainText('无法撤销或补录')
    if (cancel || includeMarks) await checkbox(p).check()
    if (cancel) {
      await button(dialog(p), '取消').click()
      await expect(tickets(p).locator('.ball')).toHaveText(numbers)
      expect(requests).toHaveLength(0)
    }
  }
  await shot(p, includeMarks ? 'include-marks' : 'keep-marks')
  if (includeMarks) {
    // Present a stale analysis version to the real service. Rechecking
    // after the rejection must not reuse the old checkbox or operation ID.
    await p.route('**/me/history/2026142*', route => route.continue({
      postData: JSON.stringify({ ...route.request().postDataJSON(), analysis_version: 0 }),
    }), { times: 1 })
    const stale = p.waitForResponse(r => deleting(r.request()))
    await button(dialog(p), '确认删除').click()
    const rejected = await stale
    expect(rejected.status()).toBe(409)
    expect((await rejected.json()).error.code).toBe('VERSION_CONFLICT')
    await button(dialog(p), '重新核对').click()
    await expect(checkbox(p)).toBeEnabled()
    await expect(checkbox(p)).not.toBeChecked()
    expect(requests).toHaveLength(1)
    const rejectedId = JSON.parse(requests.shift()).request_id
    await checkbox(p).check()
    await p.route('**/me/history/2026142*', async route => {
      const result = await route.fetch()
      expect(result.status()).toBe(200)
      expect((await result.json()).replayed).toBe(false)
      await route.abort('failed')
    }, { times: 1 })
    await button(dialog(p), '确认删除').click()
    await expect(button(dialog(p), '重试原删除')).toBeEnabled()
    expect(JSON.parse(requests[0]).request_id).not.toBe(rejectedId)
    await expect(checkbox(p)).toBeChecked()
    await expect(checkbox(p)).toBeDisabled()
    await shot(p, 'retry')
  }
  const result = p.waitForResponse(r => deleting(r.request()))
  await button(dialog(p), includeMarks ? '重试原删除' : '确认删除').click()
  const response = await result
  expect(response.status()).toBe(200)
  expect(requests).toHaveLength(includeMarks ? 2 : 1)
  expect(requests.at(-1)).toBe(requests[0])
  const input = JSON.parse(requests[0])
  expect(input).toMatchObject({ delete_analysis: includeMarks, base_version: 1, analysis_version: 1 })
  expect(await response.json()).toMatchObject({
    code: '2026142', operation_id: input.request_id, delete_analysis: includeMarks, replayed: includeMarks,
  })
  await expect(p.getByTestId('account-history-empty')).toBeVisible()
  await expect(dialog(p)).toContainText(includeMarks ? '本期分析标记已同时删除' : '标记仍可在「分析记录」中查看')
  await expect(tickets(p)).toHaveCount(0)
  await button(dialog(p), '关闭').click()
}

async function verifyAfterSync(p, numbers, includeMarks) {
  await pull(p)
  await history(p).click()
  await expect(p.getByTestId('account-history-empty')).toBeVisible()
  await expect(p.getByTestId('account-history-issue')).toHaveCount(0)
  await button(dialog(p), '关闭').click()
  await expect(p.getByTestId('older-drafts')).toBeVisible()
  await button(p, '常用号码').click()
  await expect(p.getByTestId('favorite-entry').locator('.ball')).toHaveText(numbers)
  await button(dialog(p), '关闭').click()
  await button(p, '分析记录').click()
  const targets = includeMarks ? ['2026143'] : ['2026143', '2026142']
  await expect(p.getByTestId('analysis-record')).toHaveCount(targets.length)
  for (const target of targets) {
    await dialog(p).locator('[data-target="' + target + '"]').click()
    const view = p.getByTestId('analysis-view')
    await expect(view.getByTestId('mark-circle')).toHaveCount(1)
    await expect(view.getByTestId('mark-line')).toHaveCount(target === '2026142' ? 1 : 0)
    await expect(view.locator('.archive-point').first()).toContainText(/2026139\s*红 08/)
    await button(dialog(p), '返回列表').click()
  }
  await button(dialog(p), '关闭').click()
}

async function exercise({ phone, desk, numbers, original, lost }, { ready, shot, logout }, includeMarks, retryAdd) {
  const actor = includeMarks ? phone : desk
  const peer = includeMarks ? desk : phone
  if (includeMarks) await phone.setViewportSize({ width: 320, height: 640 })
  for (const p of [actor, peer]) {
    await p.reload()
    await expect(row(p)).toHaveAttribute('data-code', '2026143')
    await ready(p)
  }
  await button(actor, '标记工具').click()
  await actor.locator(point).click()
  await expect(actor.getByTestId('mark-circle')).toHaveCount(1)
  await synced(actor)
  await button(actor, '完成标记').click()
  await pull(peer)
  await expect(peer.getByTestId('mark-circle')).toHaveCount(1)

  await openSheet(peer, numbers)
  if (includeMarks) {
    await button(dialog(peer), '预览图片').click()
    await expect(peer.getByTestId('export-preview')).toBeVisible()
  }
  await peer.context().setOffline(true)
  await peer.evaluate(() => window.dispatchEvent(new Event('offline')))
  await openSheet(actor, numbers)
  await confirmDeletion(actor, numbers, includeMarks, shot)
  if (includeMarks) await expect(peer.getByTestId('export-preview')).toBeVisible()
  else await expect(tickets(peer).locator('.ball')).toHaveText(numbers)
  await peer.context().setOffline(false)
  await online(peer)
  await expect(peer.getByTestId('account-history-empty')).toBeVisible()
  await expect(tickets(peer)).toHaveCount(0)
  await expect(peer.getByTestId('export-preview')).toHaveCount(0)
  await button(dialog(peer), '关闭').click()
  if (retryAdd) await retryAdd()

  // Replay the exact approved import from this phone, including the old marks.
  await openFromAccount(phone, '导入本机记录')
  const pending = phone.waitForResponse(r => r.url().endsWith('/me/imports'))
  await button(dialog(phone), '重试原导入').click()
  const replay = await pending
  expect(replay.status()).toBe(200)
  expect(replay.request().postData()).toBe(lost.raw)
  expect(await replay.json()).toMatchObject({ operation_id: lost.batch.request_id, replayed: true })
  await expect(dialog(phone)).toContainText('之后删除的记录也不会恢复')
  await button(dialog(phone), '完成').click()
  await openFromAccount(phone, '导入本机记录')
  await expect(dialog(phone)).toContainText(includeMarks ? '本机标记不再导入' : '保留账号原图')
  await expect(dialog(phone).getByRole('checkbox', { name: '走势图标记' })).toBeDisabled()
  await button(dialog(phone), '暂不导入').click()
  for (const p of [phone, desk]) {
    await verifyAfterSync(p, numbers, includeMarks)
    await logout(p)
  }
  expect(await localRecords(phone)).toEqual(original)
}

export async function checkDeletion(tools) {
  const keep = await prepare(tools, 'alice')
  const remove = await prepare(tools, 'anna')
  const retryAdd = await prepareOldTab(keep, tools.ready)
  await tools.fixture('cutoff')
  await exercise(keep, tools, false, retryAdd)
  await exercise(remove, tools, true)
}
