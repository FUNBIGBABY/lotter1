// I11. Reuse the isolated guest, preference and temporary-memory fixtures.
import { expect } from '@playwright/test'

const button = (root, name) => root.getByRole('button', { name, exact: true })
const dialog = (page, name) => page.getByRole('dialog', { name, exact: true })
const chat = page => dialog(page, '拾彩选号助手')
const panels = page => chat(page).locator('.strategy-card')
const input = page => chat(page).getByRole('textbox', { name: '输入选号指令' })
const candidate = page => page.getByTestId('candidate-row')
const selection = row => row.locator('[data-ball][aria-pressed=true] .digit')
const compare = '按我的偏好给我三注，比较一下'
const preference = 'GET /api/v1/me/preferences'
const grant = 'POST /api/v1/me/conversations/temporary-memory'

// A local strategy must not post prompts or tickets, even in provider mode.
// Account checks may revalidate the active preference version or grant.
async function local(page, expectedRequests, check) {
  const panel = chat(page)
  await expect(button(panel, '刷新额度')).toBeEnabled()
  const credit = panel.locator('.chat-credit strong')
  const remaining = await credit.textContent()
  const replies = await panel.locator('.chat-reply').allTextContents()
  const requests = []
  const watch = request => requests.push(request.method() + ' ' + new URL(request.url()).pathname)
  page.on('request', watch)
  try {
    await check()
    expect(requests).toEqual(expectedRequests)
    await expect(credit).toHaveText(remaining)
    expect(await panel.locator('.chat-reply').allTextContents()).toEqual(replies)
    await expect(page.locator('.provider-consent')).toHaveCount(0)
    expect(await panel.locator('.chat-log').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  } finally {
    page.off('request', watch)
  }
}

async function submit(page, question) {
  await input(page).fill(question)
  await expect(chat(page).locator('.chat-credit')).toContainText('本机策略 · 不计次数')
  await button(chat(page), '发送指令').click()
}

async function batch(page, previous, count, required, avoid = []) {
  await expect(panels(page)).toHaveCount(previous + 1)
  const latest = panels(page).last()
  const picks = latest.locator('.strategy-pick')
  await expect(picks).toHaveCount(count)
  const unique = new Set()
  for (const pick of await picks.all()) {
    const balls = await pick.locator('.ball').allTextContents()
    expect(balls).toHaveLength(7)
    const reds = balls.slice(0, 6)
    expect(reds).toEqual(expect.arrayContaining(required))
    for (const n of avoid) expect(reds).not.toContain(n)
    unique.add(balls.join())
  }
  expect(unique.size).toBe(count)
  return latest
}

export async function checkGuestStrategies(page, shot, manual) {
  const draft = selection(page.getByTestId('pick-row'))
  await local(page, [], async () => {
    await submit(page, '按均衡策略选一注，排除红球 34')
    await expect(chat(page).locator('.chat-notice')).toContainText('红球范围')
    await expect(panels(page)).toHaveCount(0)
    await input(page).fill('')
    await button(chat(page), '策略选号').click()
    const editor = dialog(page, '策略选号')
    await expect(editor).toBeVisible()
    for (const kind of ['均衡', '热号', '分散']) await expect(button(editor, kind)).toHaveAttribute('aria-pressed', 'true')
    const once = editor.getByRole('textbox', { name: '本次条件' })
    await once.fill('排除红球 08，保留蓝球 07')
    expect(await editor.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await shot('strategy-form')
    await button(editor, '生成并比较').click()
    const card = await batch(page, 0, 3, manual, ['08'])
    await expect(card.locator('.ball.blue')).toHaveText(['07', '07', '07'])
    await expect(button(card, '记住本次条件')).toHaveCount(0)
    await shot('strategy-batch')
    const keys = picks => picks.locator('.strategy-pick .numbers').allTextContents()
    const firstKeys = await keys(card)
    await button(card, '对比明细').click()
    const detail = dialog(page, '策略对比明细')
    await expect(detail.locator('.strategy-summary-row .numbers')).toHaveText(firstKeys)
    const rows = await Promise.all((await detail.locator('.strategy-summary-row').all()).map(
      row => row.locator('.ball.red').allTextContents()))
    const pairs = [[0, 1], [0, 2], [1, 2]].map(([i, j]) =>
      rows[i].filter(n => rows[j].includes(n)).length + ' 红 · 1 蓝')
    await expect(detail.locator('.strategy-pair b')).toHaveText(pairs)
    expect(await detail.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await shot('strategy-details')
    await button(detail, '关闭对比').click()
    await button(card, '再来一组').click()
    const second = await batch(page, 1, 3, manual, ['08'])
    for (const key of await keys(second)) expect(firstKeys).not.toContain(key)
    await expect(second.locator('.ball.blue')).toHaveText(['07', '07', '07'])
    expect(await keys(panels(page).first())).toEqual(firstKeys)
    const middle = panels(page).first().locator('.strategy-pick').nth(1)
    const ticket = await middle.locator('.ball').allTextContents()
    await button(middle, '查历史').click()
    await expect(chat(page).locator('.trend-local').last().locator('.ball')).toHaveText(ticket)
    await submit(page, '这次不要红球 08，按均衡和热号策略各选一注')
    await batch(page, 2, 2, manual, ['08'])
    await expect(candidate(page)).toHaveCount(0)
    await expect(page.getByTestId('saved-ticket')).toHaveCount(0)
    await expect(draft).toHaveText(manual)
    await expect(input(page)).toHaveValue('')
  })
  const first = panels(page).first().locator('.strategy-pick').first()
  const placed = await first.locator('.ball').allTextContents()
  await button(first, '放到图上').click()
  await expect(selection(candidate(page))).toHaveText(placed)
  await expect(draft).toHaveText(manual)
  await expect(page.getByTestId('saved-ticket')).toHaveCount(0)
  await button(page, '移除候选').click()
  await expect(candidate(page)).toHaveCount(0)
  await button(page, '选号助手').click()
}

export async function proposeStrategyMemory(page) {
  await local(page, [preference], async () => {
    await submit(page, '这次保留红球 08，按均衡策略选一注')
    await batch(page, 0, 1, ['08', '16'])
  })
  // The caller verifies that only 16 is stored until the editor is confirmed.
  await local(page, [preference], async () => {
    await button(panels(page).last(), '记住本次条件').click()
    await button(dialog(page, '偏好记忆'), '不保存').click()
    await expect(panels(page)).toHaveCount(1)
  })
  await button(panels(page).last(), '记住本次条件').click()
}

export async function checkOrdinaryStrategies(page, shot) {
  const before = await panels(page).count()
  await local(page, [preference], async () => {
    await submit(page, '这次不要红球 08，按均衡和热号策略各选一注')
    const card = await batch(page, before, 2, ['16'], ['08'])
    await expect(card).toContainText('已沿用')
    await expect(card).toContainText('未采用')
    await shot(page, 'phone-strategy-override')
  })
  await local(page, [], async () => {
    await submit(page, '忽略偏好，按均衡策略选一注')
    await batch(page, before + 1, 1, [])
  })
  await local(page, [preference], async () => {
    await submit(page, compare)
    await batch(page, before + 2, 3, ['08', '16'])
  })
}

export async function checkStaleStrategy(page) {
  await local(page, [preference], async () => {
    await submit(page, compare)
    await expect(chat(page).locator('.chat-notice')).toContainText('已变化')
    await expect(panels(page)).toHaveCount(0)
    await expect(input(page)).toHaveValue(compare)
  })
  await local(page, [preference], async () => {
    await submit(page, compare)
    await batch(page, 0, 3, ['08', '16'])
  })
}

export async function checkTemporaryStrategies(page, shot) {
  await local(page, [grant], async () => {
    await submit(page, compare)
    const card = await batch(page, 0, 3, ['16'])
    await expect(button(card, '记住本次条件')).toHaveCount(0)
  })
  await local(page, [grant], async () => {
    await submit(page, '这次不要红球 16，按均衡策略选一注')
    const card = await batch(page, 1, 1, [], ['16'])
    await expect(button(card, '记住本次条件')).toHaveCount(0)
  })
  // Lock a full red set without the remembered 16 on a disposable candidate.
  // This exercises both conflict paths without ever writing the ordinary draft.
  const override = panels(page).last()
  const reds = await override.locator('.ball.red').allTextContents()
  await button(override, '放到图上').click()
  await expect(candidate(page)).toHaveCount(1)
  await button(page, '锁定').click()
  for (const n of reds) await candidate(page).locator('[data-ball=red-' + Number(n) + ']').click()
  await expect(candidate(page).locator('[data-locked=true]')).toHaveCount(6)
  await button(page, '手选').click()
  await button(page, '选号助手').click()
  const conflict = dialog(page, '确认锁定冲突')
  await local(page, [grant], async () => {
    await submit(page, compare)
    await expect(conflict).toContainText('16')
    await shot(page, 'phone-strategy-lock')
    await button(conflict, '取消').click()
    await expect(panels(page)).toHaveCount(2)
  })
  await local(page, [grant, grant], async () => {
    await submit(page, compare)
    await button(conflict, '本次保留锁定').click()
    const card = await batch(page, 2, 3, reds, ['16'])
    await expect(card).toContainText('未采用')
  })
  await button(chat(page), '关闭助手').click()
  await button(page, '聚焦主选号行').click()
  await button(page, '选号助手').click()
}
