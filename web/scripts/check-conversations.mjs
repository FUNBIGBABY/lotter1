// A25 and A13. Two independent sessions use one disposable account.
import { expect } from '@playwright/test'
import { replay } from './check-boundaries.mjs'
import { synced } from './check-sync.mjs'

const button = (p, name) => p.getByRole('button', { name, exact: true })
const chat = p => p.getByRole('dialog', { name: '拾彩选号助手', exact: true })
const history = p => p.getByRole('dialog', { name: '会话历史', exact: true })
const cards = p => chat(p).locator('.chat-reply:has(.numbers)')
const rows = p => p.getByTestId('candidate-row')
const main = p => p.getByTestId('pick-row')
const chosen = row => row.locator('[data-ball][aria-pressed=true] .digit')
const saved = p => p.getByTestId('saved-ticket')
const submit = p => button(chat(p), '发送指令').click()
const input = p => chat(p).getByRole('textbox', { name: '输入选号指令' })
const close = p => button(chat(p), '关闭助手').click()

async function open(p) {
  await button(p, '选号助手').click()
  await expect(chat(p)).toBeVisible()
  expect(await chat(p).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  expect(await chat(p).locator('.conversation-nav').evaluate(el => el.clientHeight)).toBeLessThan(90)
}

async function list(p) {
  await button(chat(p), '会话历史').click()
  await expect(history(p)).toBeVisible()
  await expect(history(p).getByTestId('conversation-item')).toHaveCount(1)
}

async function resume(p, count) {
  await list(p)
  await button(history(p), '继续对话第1项').click()
  await expect(cards(p)).toHaveCount(count)
}

// I07-B. Only the dedicated driver enables this scenario. One structured request.
export async function checkProvider({ device, login, ready, shot, fixture, logout, refresh }) {
  const p = await device(375)
  const requests = []
  p.on('request', req => {
    if (req.url().endsWith('/conversations/suggest')) requests.push(req.postDataJSON())
  })
  await login(p, 'alice', true)
  await open(p)
  await expect(chat(p)).toContainText('DeepSeek 试用')
  await input(p).fill('保留红球 08、16')
  await submit(p)
  const dialog = p.getByRole('dialog', { name: '确认本次 DeepSeek 请求' })
  await expect(dialog).toContainText('不会向 DeepSeek 发送聊天原文')
  await shot(p, 'account-consent')
  await button(dialog, '取消').click()
  await expect(dialog).toHaveCount(0)
  expect(requests).toHaveLength(0)
  await submit(p)
  await button(dialog, '确认发送').click()
  await expect(cards(p)).toHaveCount(1, { timeout: 30000 })
  await expect(cards(p)).toContainText('DeepSeek 组合')
  const balls = await cards(p).locator('.ball').allTextContents()
  expect(balls.slice(0, 6)).toEqual(expect.arrayContaining(['08', '16']))
  expect(requests).toHaveLength(1)
  expect(requests[0].suggestion.provider_consent).toBe('deepseek')
  expect(requests[0].suggestion.message ?? '').toBe('')
  await button(cards(p), '再生成').click()
  await expect(dialog).toBeVisible()
  await button(dialog, '取消').click()
  await close(p)
  await fixture('cutoff')
  await refresh(p, '2026143')
  await fixture('reveal')
  await button(p, '核实期次').click()
  await expect(p.locator('.draw-status')).not.toContainText('等待官方结果')
  await ready(p)
  await replay(p, shot)
  await ready(p)
  await open(p)
  await resume(p, 1)
  await expect(cards(p)).toContainText('DeepSeek 组合')
  await expect(cards(p).locator('.ball')).toHaveText(balls)
  expect(requests).toHaveLength(1)
  await close(p)
  await logout(p)
}

async function temporary(p, requests, shot) {
  await open(p)
  await button(chat(p), '临时对话').click()
  await expect(button(chat(p), '结束临时对话')).toBeVisible()
  await expect(cards(p)).toHaveCount(0)
  await input(p).fill('以后都保留 17')
  await submit(p)
  await expect(chat(p)).toContainText('临时对话不会修改长期偏好')
  await expect(input(p)).toHaveValue('保留 17')
  expect(requests).toHaveLength(3)
  await submit(p)
  await expect(cards(p)).toHaveCount(1)
  await button(cards(p), '再生成').click()
  await expect(cards(p)).toHaveCount(2)
  const first = await cards(p).first().locator('.ball').allTextContents()
  const second = await cards(p).last().locator('.ball').allTextContents()
  expect(first).not.toEqual(second)
  for (const ticket of [first, second]) {
    expect(ticket).toHaveLength(7)
    expect(ticket.slice(0, 6)).toContain('17')
  }
  await shot(p, 'temporary')
  await button(cards(p).first(), '放到图上').click()
  await expect(chosen(rows(p))).toHaveText(first)
  await expect(chosen(main(p))).toHaveCount(0)
  await open(p)
  await button(cards(p).last(), '放到图上').click()
  await expect(rows(p)).toHaveCount(2)
  await expect(chosen(rows(p).last())).toHaveText(second)
  await expect(saved(p)).toHaveCount(0)

  // The ordinary draft must remain independent even while confirming a temporary card.
  await main(p).locator('[data-ball=red-2]').click()
  await expect(chosen(main(p))).toHaveText(['02'])
  await synced(p)
  await button(p, '聚焦 AI 选号 2').click()
  await button(p, '加入账号号码单').click()
  await expect(saved(p)).toContainText('AI 辅助')
  await expect(saved(p).locator('.ball')).toHaveText(second)
  await expect(chosen(rows(p))).toHaveText(first)
  await expect(chosen(main(p))).toHaveText(['02'])
  await open(p)
  await button(chat(p), '结束临时对话').click()
  await expect(button(chat(p), '临时对话')).toBeVisible()
  await expect(cards(p)).toHaveCount(0)
  await close(p)
  await expect(rows(p)).toHaveCount(0)
  await expect(chosen(main(p))).toHaveText(['02'])
  await expect(p.locator('.assistant-result')).toHaveCount(0)
  return second
}

// The request is already charged when the user ends the temporary chat.
// Hold only the HTTP delivery and check that no late card enters ordinary history.
async function endBeforeDelivery(p) {
  await open(p)
  await button(chat(p), '临时对话').click()
  let release, arrived, finished
  const wait = new Promise(resolve => { release = resolve })
  const sent = new Promise(resolve => { arrived = resolve })
  const done = new Promise(resolve => { finished = resolve })
  await p.route('**/me/conversations/suggest', async route => {
    const response = await route.fetch()
    arrived(response.status())
    await wait
    await route.fulfill({ response }).catch(() => {})
    finished()
  }, { times: 1 })
  await button(chat(p), '另选一组').click()
  expect(await sent).toBe(200)
  await button(chat(p), '结束临时对话').click()
  await expect(chat(p)).toContainText('临时对话已结束')
  release()
  await done
  await expect(chat(p)).toContainText('今日剩余 14 次')
  await expect(cards(p)).toHaveCount(0)
  await close(p)
  await expect(p.locator('.assistant-result')).toHaveCount(0)
}

export async function checkConversations({ device, login, logout, ready, fixture, shot, refresh }) {
  const requests = [], drafts = [], picks = []
  function watch(p) {
    p.on('request', request => {
      const path = new URL(request.url()).pathname
      if (path === '/api/v1/me/conversations/suggest') requests.push(request.postDataJSON())
      if (path.startsWith('/api/v1/me/drafts/') && request.method() === 'PUT') drafts.push(request.postDataJSON().value)
      if (path.endsWith('/picks') && request.method() === 'POST') picks.push(request.postDataJSON())
    })
  }

  const desk = await device(1366)
  watch(desk)
  await expect(button(desk, '选号助手')).toHaveCount(0)
  await login(desk, 'alice', true)
  await open(desk)
  await input(desk).fill('生日 1998-08-16')
  await submit(desk)
  await expect(input(desk)).toHaveValue('保留红球 08、16')
  expect(requests).toHaveLength(0)
  await submit(desk)
  await expect(cards(desk)).toHaveCount(1)
  expect(requests[0]).toMatchObject({ mode: 'ordinary', conversation_id: null, base_version: 0,
    suggestion: { issue: '2026142', draft: { pick: { reds: [8, 16] } } } })
  const first = await cards(desk).locator('.ball').allTextContents()
  await desk.reload()
  await ready(desk)
  await open(desk)
  await resume(desk, 1)
  await expect(cards(desk).locator('.ball')).toHaveText(first)
  await button(chat(desk), '新建对话').click()
  await expect(cards(desk)).toHaveCount(0)
  await close(desk)

  await fixture('resend')
  const phone = await device(360)
  watch(phone)
  await login(phone, 'alice', false)
  await open(phone)
  await resume(phone, 1)
  await expect(cards(phone).locator('.ball')).toHaveText(first)
  await input(phone).fill('请帮我保留红球 07、21')
  await submit(phone)
  await expect(cards(phone)).toHaveCount(2)
  expect(requests[1]).toMatchObject({ mode: 'ordinary', conversation_id: expect.any(String), base_version: 1,
    suggestion: { issue: '2026142', draft: { pick: { reds: [7, 21] } } } })
  await close(phone)
  await fixture('cutoff')
  await refresh(desk, '2026143')
  await refresh(phone, '2026143')
  await open(desk)
  await resume(desk, 2)
  for (const old of await cards(desk).all()) {
    await expect(old).toContainText('2026142')
    await expect(old).toContainText('原期记录，仅供查看')
    await expect(old.getByRole('button')).toHaveCount(0)
  }
  await button(chat(desk), '另选一组').click()
  await expect(cards(desk)).toHaveCount(3)
  await expect(cards(desk).last()).toContainText('2026143')
  await expect(button(cards(desk).last(), '放到图上')).toBeEnabled()
  expect(requests[2]).toMatchObject({ mode: 'ordinary', conversation_id: requests[1].conversation_id,
    base_version: 2, suggestion: { issue: '2026143' } })
  await shot(desk, 'continued')
  await close(desk)

  const accepted = await temporary(phone, requests, shot)
  expect(requests).toHaveLength(5)
  for (const request of requests.slice(3)) {
    expect(request).toMatchObject({ mode: 'temporary', conversation_id: null, base_version: 0,
      suggestion: { draft: { pick: { reds: [17] } } } })
  }
  for (const request of requests) expect(request.suggestion.message ?? '').toBe('')
  expect(JSON.stringify(requests)).not.toMatch(/1998-08-16|生日|请帮我|保留|以后/)
  expect(picks).toHaveLength(1)
  expect(picks[0]).toMatchObject({ origin: 'ai', reds: accepted.slice(0, 6).map(Number), blue: Number(accepted[6]) })
  expect(picks[0]).not.toHaveProperty('draft_version')
  expect(drafts).toMatchObject([{ origin: 'manual', pick: { reds: [2], blue: null } }])

  // A25. Only the original conversation and explicitly saved pick survive reload.
  await phone.reload()
  await ready(phone)
  await expect(chosen(main(phone))).toHaveText(['02'])
  await expect(rows(phone)).toHaveCount(0)
  await expect(saved(phone).locator('.ball')).toHaveText(accepted)
  await endBeforeDelivery(phone)
  expect(requests[5]).toMatchObject({ mode: 'temporary', conversation_id: null, base_version: 0 })

  // Publish 2026142 while the old conversation, AI pick and real draft still exist.
  // Open that conversation on the same device immediately before entering replay.
  await fixture('reveal')
  await button(phone, '核实期次').click()
  await expect(phone.locator('.draw-status')).not.toContainText('等待官方结果')
  await ready(phone)
  await open(phone)
  await resume(phone, 3)
  await expect(cards(phone).first().locator('.ball')).toHaveText(first)
  await expect(cards(phone).last()).toContainText('原期记录，仅供查看')
  await close(phone)
  await replay(phone, shot)
  await ready(phone)
  await expect(main(phone)).toHaveAttribute('data-code', '2026143')
  await expect(chosen(main(phone))).toHaveText(['02'])
  await expect(saved(phone).locator('.ball')).toHaveText(accepted)
  await expect(rows(phone)).toHaveCount(0)
  expect(requests).toHaveLength(6)
  await open(phone)
  await resume(phone, 3)
  await expect(cards(phone).first().locator('.ball')).toHaveText(first)
  await list(phone)
  await button(history(phone), '删除对话第1项').click()
  await button(history(phone), '取消').click()
  await button(history(phone), '删除对话第1项').click()
  await shot(phone, 'delete')
  await button(history(phone), '确认删除').click()
  await expect(history(phone)).toContainText('还没有普通会话')
  await button(history(phone), '返回聊天').click()
  await expect(chat(phone)).toContainText('原会话已删除')
  await expect(cards(phone)).toHaveCount(0)
  await close(phone)
  await ready(phone)
  await expect(saved(phone).locator('.ball')).toHaveText(accepted)
  await expect(chosen(main(phone))).toHaveText(['02'])
  await button(phone, '清空选号').click()
  await synced(phone)
  await logout(phone)
  await expect(button(phone, '选号助手')).toHaveCount(0)

  await desk.reload()
  await ready(desk)
  await expect(chosen(main(desk))).toHaveCount(0)
  await expect(saved(desk).locator('.ball')).toHaveText(accepted)
  await open(desk)
  await button(chat(desk), '会话历史').click()
  await expect(history(desk)).toContainText('还没有普通会话')
  await button(history(desk), '返回聊天').click()
  await close(desk)
  await logout(desk)
}
