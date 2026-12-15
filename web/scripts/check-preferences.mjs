// A09, A17 and A24. All interactions use the real account form and two cookie jars.
import { expect } from '@playwright/test'
import { checkOrdinaryStrategies, checkStaleStrategy, proposeStrategyMemory } from './check-strategies.mjs'

const button = (root, name) => root.getByRole('button', { name, exact: true })
const dialog = (p, name) => p.getByRole('dialog', { name, exact: true })
const chat = p => dialog(p, '拾彩选号助手')
const history = p => dialog(p, '会话历史')
const panel = p => dialog(p, '偏好记忆')
const toggle = p => panel(p).getByRole('switch', { name: '长期偏好记忆' })
const items = p => panel(p).getByTestId('preferences')
const cards = p => chat(p).locator('.chat-reply:has(.numbers)')
const input = p => chat(p).getByRole('textbox', { name: '输入选号指令' })
const close = p => button(chat(p), '关闭助手').click()
const back = p => button(panel(p), '返回选号助手').click()

function watch(p, turns) {
  const calls = []
  p.on('request', request => {
    const path = new URL(request.url()).pathname
    if (path === '/api/v1/me/conversations/suggest') turns.push(request.postDataJSON())
    if (path === '/api/v1/me/preferences') {
      calls.push(request.method() === 'PUT' ? request.postDataJSON() : request.method())
    }
  })
  return calls
}

async function open(p) {
  await button(p, '选号助手').click()
  await expect(chat(p)).toBeVisible()
  expect(await chat(p).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
}

async function say(p, text) {
  await input(p).fill(text)
  await button(chat(p), '发送指令').click()
}

async function saved(p, labels) {
  await expect(toggle(p)).toBeEnabled()
  await expect(toggle(p)).toHaveAttribute('aria-checked', 'true')
  await expect(items(p).getByRole('button')).toHaveText(labels)
  expect(await panel(p).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
}

async function disabled(p) {
  await expect(toggle(p)).toBeEnabled()
  await expect(toggle(p)).toHaveAttribute('aria-checked', 'false')
  await expect(items(p)).toHaveCount(0)
}

async function reopen(p, count) {
  await button(chat(p), '会话历史').click()
  await expect(history(p).getByTestId('conversation-item')).toHaveCount(1)
  await button(history(p), '继续对话第1项').click()
  await expect(cards(p)).toHaveCount(count)
}

async function saveRed(p, number, previous, next, propose = () => say(p, '帮我记住 ' + number)) {
  await propose()
  await saved(p, previous)
  await expect(panel(p)).toContainText('保留红球 ' + number)
  await button(panel(p), '确认保存').click()
  await expect(panel(p)).toContainText('已保存偏好')
  await saved(p, next)
  await back(p)
}

async function recoverWrite(p, shot) {
  await say(p, '你记住了什么')
  const original = ['08保留红球', '16保留红球']
  const changed = ['08排除红球', '16保留红球']
  await saved(p, original)
  const edit = async () => {
    await panel(p).getByLabel('偏好类型', { exact: true }).selectOption('exclude')
    await panel(p).getByLabel('偏好号码', { exact: true }).fill('08')
    await button(panel(p), '保存偏好').click()
  }
  // Fail before delivery. A fresh GET must still show the committed choices.
  await p.route('**/me/preferences', route => route.request().method() === 'PUT'
    ? route.abort('failed') : route.continue(), { times: 1 })
  await edit()
  const alert = panel(p).getByRole('alert')
  await expect(alert).toBeVisible()
  await expect(panel(p)).not.toContainText('已保存偏好')
  await expect(items(p).getByRole('button')).toHaveText(original)
  await shot(p, 'phone-retry')
  await button(alert, '刷新偏好').click()
  await saved(p, original)
  await edit()
  await saved(p, changed)
  await button(panel(p), '移除红球 08').click()
  await button(panel(p), '确认移除').click()
  await saved(p, ['16保留红球'])
  await button(panel(p), '撤销').click()
  await saved(p, changed)
  await toggle(p).click()
  await disabled(p)
  await toggle(p).click()
  await saved(p, changed)
  await back(p)
}

async function temporary(p, calls, turns) {
  const before = calls.length
  await button(chat(p), '临时对话').click()
  await expect(button(chat(p), '结束临时对话')).toBeVisible()
  await expect(chat(p).locator('.preference-bar')).toHaveCount(0)
  await say(p, '你记住了什么')
  await expect(chat(p)).toContainText('临时对话不读写长期偏好')
  await say(p, '帮我记住 22')
  await expect(input(p)).toHaveValue('保留 22')
  await expect(chat(p)).toContainText('临时对话不会修改长期偏好')
  await button(chat(p), '发送指令').click()
  await expect(cards(p)).toHaveCount(1)
  await expect(cards(p).locator('.memory-used')).toHaveCount(0)
  expect(turns.at(-1)).toMatchObject({ mode: 'temporary', suggestion: { draft: { pick: { reds: [22] } } } })
  expect(turns.at(-1)).not.toHaveProperty('memory_version')
  expect(calls).toHaveLength(before)
  await button(chat(p), '结束临时对话').click()
  await button(chat(p), '查看我的偏好').click()
  await saved(p, ['08排除红球', '16保留红球'])
}

export async function checkPreferences({ device, login, logout, ready, fixture, shot }) {
  const turns = []
  const desk = await device(1366)
  const desktopCalls = watch(desk, turns)
  await login(desk, 'alice', true)
  await open(desk)
  await say(desk, '帮我记住 08')
  await disabled(desk)
  await expect(panel(desk)).toContainText('保留红球 08')
  await expect(button(panel(desk), '确认保存')).toHaveCount(0)
  await shot(desk, 'desktop-disabled')
  await back(desk)
  await button(chat(desk), '保留已选并补齐').click()
  await expect(cards(desk)).toHaveCount(1)
  await desk.reload()
  await ready(desk)
  await open(desk)
  await reopen(desk, 1)
  await button(chat(desk), '另选一组').click()
  await expect(cards(desk)).toHaveCount(2)
  expect(turns).toHaveLength(2)
  for (const request of turns) expect(request).not.toHaveProperty('memory_version')
  expect(turns[1]).toMatchObject({ mode: 'ordinary', base_version: 1, conversation_id: expect.any(String) })
  expect(desktopCalls.every(c => c === 'GET')).toBe(true)

  await button(chat(desk), '偏好记忆').click()
  await disabled(desk)
  await toggle(desk).click()
  await saved(desk, [])
  await back(desk)
  await saveRed(desk, '16', [], ['16保留红球'])
  expect(desktopCalls.filter(c => c !== 'GET')).toEqual([
    { base_version: 0, enabled: true },
    { base_version: 1, items: [{ color: 'red', num: 16, choice: 'keep' }] },
  ])
  await fixture('resend')
  const phone = await device(360)
  const mobileCalls = watch(phone, turns)
  await login(phone, 'alice', false)
  await open(phone)
  await say(phone, '你记住了什么')
  await saved(phone, ['16保留红球'])
  await shot(phone, 'phone-synced')
  await back(phone)

  await button(chat(desk), '会话历史').click()
  await button(history(desk), '删除对话第1项').click()
  await button(history(desk), '确认删除').click()
  await expect(history(desk)).toContainText('还没有普通会话')
  await button(history(desk), '返回聊天').click()
  await close(desk)
  await button(chat(phone), '查看我的偏好').click()
  await saved(phone, ['16保留红球'])
  await back(phone)
  await input(phone).fill('尚未发送的指令')
  await button(chat(phone), '按我的偏好').click()
  await expect(cards(phone)).toHaveCount(1)
  await expect(input(phone)).toHaveValue('尚未发送的指令')
  await expect(cards(phone)).toContainText('本次未手动指定号码')
  await expect(cards(phone)).toContainText('本次沿用「保留红球 16」')
  expect(turns[2]).toMatchObject({ mode: 'ordinary', memory_version: 2, conversation_id: null })

  await saveRed(phone, '08', ['16保留红球'], ['08保留红球', '16保留红球'], () => proposeStrategyMemory(phone))
  await open(desk)
  await checkStaleStrategy(desk)
  await close(desk)
  await checkOrdinaryStrategies(phone, shot)
  await say(phone, '这次不要 08')
  await expect(cards(phone)).toHaveCount(2)
  const choice = cards(phone).last()
  await expect(choice).toContainText('本次沿用「保留红球 16」')
  await expect(choice).toContainText('本次未采用「保留红球 08」')
  const reds = (await choice.locator('.ball').allTextContents()).slice(0, 6)
  expect(reds).toContain('16')
  expect(reds).not.toContain('08')
  expect(turns[3]).toMatchObject({ memory_version: 3, suggestion: { draft: { excluded: { reds: [8] } } } })
  await shot(phone, 'phone-override')
  await recoverWrite(phone, shot)
  await temporary(phone, mobileCalls, turns)
  await button(panel(phone), '清空偏好').click()
  await button(panel(phone), '确认清空').click()
  await saved(phone, [])
  await toggle(phone).click()
  await disabled(phone)
  await back(phone)
  await close(phone)
  await logout(phone)

  // The old card explains the original decision without restoring cleared preferences.
  await desk.reload()
  await ready(desk)
  await open(desk)
  await reopen(desk, 2)
  await expect(chat(desk).locator('.strategy-card')).toHaveCount(0)
  await expect(cards(desk).last()).toContainText('本次未采用「保留红球 08」')
  await shot(desk, 'desktop-history')
  await button(chat(desk), '偏好记忆').click()
  await disabled(desk)
  await back(desk)
  await close(desk)
  await logout(desk)
  expect(turns).toHaveLength(5)
  for (const turn of turns) expect(turn.suggestion.message ?? '').toBe('')
}
