// A25 and A13. Two independent sessions use one disposable account.
import { expect } from '@playwright/test'
import { replay } from './check-boundaries.mjs'
import { synced } from './check-sync.mjs'
import { checkLocalOverlap, checkLocalTrends } from './check-trend-queries.mjs'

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

// I08 and I09. Only the isolated offline driver runs these fixed questions.
const pickQuestion = '你可以根据过去10期中奖走势为我生成一期吗'
const whyQuestion = '为什么最近5期的频次不能预测下一期？'
const temporaryQuestion = '过去7期中出现次数多的球一定会再开吗？'
const answers = ['这注红球的奇数和偶数各有三个', '每次开奖相互独立', '短期内出现较多']
const sample = ['01', '02', '03', '04', '05', '06', '01']

async function ask(p, mode, question, size, answer, shot, follow) {
  const requests = []
  const watch = req => {
    if (req.url().endsWith('/suggest')) requests.push(req.postDataJSON())
  }
  p.on('request', watch)
  const dialog = p.getByRole('dialog', { name: '确认本次 DeepSeek 请求' })
  const from = String(2026142 - size)
  const range = from + ' – 2026141'
  await input(p).fill(question)
  await submit(p)
  await expect(dialog.locator('.provider-question')).toHaveText(question)
  await expect(dialog).toContainText((follow ? '引用追问 · ' : '自然语言提问 · ') + range)
  await expect(dialog).toContainText(size + ' 期已核实样本')
  if (follow) {
    const reference = dialog.locator('.provider-reference')
    await expect(reference).toContainText(follow.answer)
    await expect(reference).toContainText('红球 ' + follow.balls.slice(0, 6).join('、') + '，蓝球 ' + follow.balls[6])
    await expect(dialog).toContainText('不发送其他对话、原提问、长期偏好或账号资料')
    if (follow.edit) await expect(dialog.locator('.provider-edit')).toHaveText(follow.summary)
    else await expect(dialog.locator('.provider-edit')).toHaveCount(0)
    await expect(dialog).not.toContainText(pickQuestion)
  } else {
    await expect(dialog.locator('.provider-reference')).toHaveCount(0)
    await expect(dialog).toContainText('不发送历史对话、长期偏好或账号资料')
  }
  await expect(dialog).toContainText(mode === 'ordinary' ? '不存问题原文' : '本次问答不存入账号历史')
  await expect(dialog).toContainText('API 费用')
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().width <= innerWidth)).toBe(true)
  if (shot) {
    await shot('consent')
    await button(dialog, '取消').click()
    await expect(dialog).toHaveCount(0)
    await expect(input(p)).toHaveValue(question)
    await submit(p)
    await expect(dialog.locator('.provider-question')).toHaveText(question)
  }
  expect(requests).toHaveLength(0)
  await button(dialog, '确认发送').click()
  const reply = chat(p).locator('.chat-reply').last()
  await expect(reply.locator('.chat-answer')).toContainText(answer)
  await expect(reply.locator('.chat-meta')).toHaveText('DeepSeek · ' + (follow ? '追问' : '提问') + ' · ' + range)
  await expect(reply.locator('.chat-stats b')).toHaveCount(49)
  await expect(input(p)).toHaveValue('')
  await expect(chat(p).locator('.chat-user').last()).toHaveText(question)
  await expect(button(chat(p), '刷新额度')).toBeEnabled()
  expect(requests).toHaveLength(1)
  p.off('request', watch)
  const [sent] = requests
  const data = mode === 'guest' ? sent : sent.suggestion
  expect(data).toMatchObject({
    action: 'ask', provider_consent: 'deepseek', question_consent: true,
    from_issue: from, to_issue: '2026141', message: question,
  })
  expect(data.draft.pick).toEqual({ reds: [], blue: null })
  if (follow) {
    expect(data.reference_consent).toBe(true)
    expect(data.reference).toMatchObject({
      answer: follow.answer, token: expect.stringMatching(/^[0-9a-f]{64}$/), issue: '2026142',
      from_issue: from, to_issue: '2026141',
      candidate: { reds: follow.balls.slice(0, 6).map(Number), blue: Number(follow.balls[6]) },
    })
  } else {
    expect(data.reference).toBeUndefined()
    expect(data.reference_consent).toBeUndefined()
  }
  expect(data.edit).toEqual(follow?.edit)
  if (mode !== 'guest') {
    expect(sent.mode).toBe(mode)
    expect(sent).not.toHaveProperty('memory_version')
    expect(sent).not.toHaveProperty('temporary_grant')
  }
  if (question === pickQuestion || follow?.next) {
    await expect(reply.locator('.ball')).toHaveText(follow?.next ?? sample)
    await expect(button(reply, '放到图上')).toBeEnabled()
  } else {
    await expect(reply.locator('.numbers, .chat-card-actions')).toHaveCount(0)
  }
  const table = reply.locator('.chat-reference-counts')
  if (follow && !follow.next) {
    await expect(table.locator('caption')).toHaveText('本次统计 · 引用号码')
    await expect(table.locator('th')).toHaveText(['红01', '红02', '红03', '红04', '红05', '红06', '蓝01'])
    await expect(table.locator('td')).toHaveText(['3次', '5次', '1次', '1次', '1次', '1次', '1次'])
    expect(await reply.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  } else await expect(table).toHaveCount(0)
  if (shot) await shot('answer')
  return data
}

export async function questionPair(p, mode, shot) {
  await expect(chat(p)).toContainText('今日剩余 20 次')
  await input(p).fill('给 me@example.invalid 选号')
  await submit(p)
  await expect(chat(p)).toContainText('请移除个人信息')
  await input(p).fill('帮我按最近30期生成一注')
  await submit(p)
  await expect(chat(p)).toContainText('请调整期数或扩大走势范围')
  await ask(p, mode, pickQuestion, 10, answers[0], shot)
  await expect(chat(p)).toContainText('今日剩余 19 次')
  await button(cards(p), '再生成').click()
  const dialog = p.getByRole('dialog', { name: '确认本次 DeepSeek 请求' })
  await expect(dialog.locator('.provider-question')).toHaveText(pickQuestion)
  await button(dialog, '取消').click()
  await expect(dialog).toHaveCount(0)
  await ask(p, mode, whyQuestion, 5, answers[1])
  await expect(chat(p)).toContainText('今日剩余 18 次')
  await expect(cards(p)).toHaveCount(1)
  await shot('text')
}

export async function checkQuestions({ device, login, logout, fixture, shot }) {
  const desk = await device(1366)
  await login(desk, 'alice', true)
  await open(desk)
  await questionPair(desk, 'ordinary', name => shot(desk, 'desktop-' + name))
  await close(desk)
  await logout(desk)

  await fixture('resend')
  const phone = await device(360)
  await login(phone, 'alice', false)
  await open(phone)
  await resume(phone, 1)
  await expect(chat(phone).locator('.chat-user')).toHaveText(['自然语言提问', '自然语言提问'])
  await expect(chat(phone).locator('.chat-answer')).toContainText(answers.slice(0, 2))
  await expect(cards(phone).locator('.ball')).toHaveText(sample)
  await expect(chat(phone)).not.toContainText(pickQuestion)
  await expect(chat(phone)).not.toContainText(whyQuestion)
  await shot(phone, 'phone-history')
  await button(chat(phone), '临时对话').click()
  await expect(button(chat(phone), '结束临时对话')).toBeVisible()
  await ask(phone, 'temporary', temporaryQuestion, 7, answers[2], name => shot(phone, 'phone-' + name))
  await expect(chat(phone)).toContainText('今日剩余 17 次')
  await button(chat(phone), '结束临时对话').click()
  await expect(button(chat(phone), '临时对话')).toBeVisible()
  await expect(chat(phone)).not.toContainText(temporaryQuestion)
  await expect(chat(phone)).not.toContainText(answers[2])
  await close(phone)
  await logout(phone)
}

// I09. A text-only reply may be followed by an edit of the last ticket.
const original = { balls: sample, answer: '这注红球的奇数和偶数各有三个，仅供参考。' }
const redQuestion = '把上一注的红球03换成09，其他保持不变'
const redChange = {
  ...original, edit: { color: 'red', remove: 3, replace_with: 9 }, summary: '红球 03 换成 09，其余号码不变。',
  next: ['01', '02', '04', '05', '06', '09', '01'],
}
const blueChange = {
  balls: redChange.next, answer: '已把红球03替换为09，其他号码保持不变。',
  edit: { color: 'blue', remove: 1, replace_with: 7 }, summary: '蓝球 01 换成 07，其余号码不变。',
  next: ['01', '02', '04', '05', '06', '09', '07'],
}

async function blockedEdit(p, question, message) {
  await expect(button(chat(p), '刷新额度')).toBeEnabled()
  await input(p).fill(question)
  await submit(p)
  await expect(chat(p).locator('.chat-notice')).toContainText(message)
  await expect(p.locator('.provider-consent')).toHaveCount(0)
  await input(p).fill('')
}

async function pickAndFollow(p, mode) {
  const pick = await ask(p, mode, pickQuestion, 10, original.answer)
  const follow = button(cards(p), '追问')
  await follow.click()
  await expect(chat(p).locator('.chat-quote')).toBeVisible()
  if (mode !== 'temporary') {
    await input(p).fill('为什么刚才选了红球03？')
    await button(chat(p), '取消引用').click()
    await expect(chat(p).locator('.chat-quote')).toHaveCount(0)
    await submit(p)
    const dialog = p.getByRole('dialog', { name: '确认本次 DeepSeek 请求' })
    await expect(dialog).toBeVisible()
    await expect(dialog.locator('.provider-reference')).toHaveCount(0)
    await button(dialog, '取消').click()
    await input(p).fill('')
  }
  const why = await ask(p, mode, '为什么刚才选了红球03？', 10, '红球03提供了一个小奇数', null, original)
  if (mode === 'ordinary') expect(pick.context_id).toBeUndefined()
  else expect(pick.context_id).toMatch(/^[a-f0-9-]{36}$/)
  expect(why.context_id).toBe(pick.context_id)
  await expect(cards(p)).toHaveCount(1)
  return pick.context_id
}

async function editPair(p, mode, shot, contextId) {
  await blockedEdit(p, '把01换成08', '请注明红球或蓝球')
  const red = await ask(p, mode, redQuestion, 10, blueChange.answer, name => shot('red-' + name), redChange)
  const blue = await ask(p, mode, '把刚才的蓝球换成07，其他不变', 10, '已换成蓝球07', null, blueChange)
  expect(red.context_id).toBe(contextId)
  expect(blue.context_id).toBe(contextId)
  expect(red.reference.token).not.toBe(blue.reference.token)
  await expect(cards(p)).toHaveCount(3)
  await expect(cards(p).first().locator('.ball')).toHaveText(sample)
  await expect(cards(p).nth(1).locator('.ball')).toHaveText(redChange.next)
  await expect(chat(p)).toContainText('今日剩余 16 次')
  expect(await chat(p).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await shot('blue')
}

export async function guestFollowUps(page, shot) {
  const contextId = await pickAndFollow(page, 'guest')
  await shot('counts')
  await editPair(page, 'guest', shot, contextId)
  await checkLocalTrends(page, shot)
  await checkLocalOverlap(page, 3, shot)
}

export async function checkFollowUps({ device, login, logout, fixture, shot, refresh }) {
  const desk = await device(1366)
  await login(desk, 'alice', true)
  await open(desk)
  await pickAndFollow(desk, 'ordinary')
  await checkLocalOverlap(desk, 4)
  await button(chat(desk), '新建对话').click()
  await expect(chat(desk).locator('.trend-local')).toHaveCount(0)
  await blockedEdit(desk, redQuestion, '没有可引用的候选号')
  await close(desk)
  await logout(desk)

  await fixture('resend')
  const phone = await device(360)
  await login(phone, 'alice', false)
  await open(phone)
  await resume(phone, 1)
  await expect(chat(phone).locator('.chat-user')).toHaveText(['自然语言提问', '自然语言提问'])
  await expect(chat(phone).locator('.trend-local')).toHaveCount(0)
  await editPair(phone, 'ordinary', name => shot(phone, 'phone-' + name))
  await button(chat(phone), '临时对话').click()
  await expect(button(chat(phone), '结束临时对话')).toBeVisible()
  await blockedEdit(phone, redQuestion, '没有可引用的候选号')
  await pickAndFollow(phone, 'temporary')
  await checkLocalOverlap(phone, 4)
  // A follow-up on a plain answer must not smuggle in the older ticket.
  const dialog = phone.getByRole('dialog', { name: '确认本次 DeepSeek 请求' })
  await input(phone).fill('可以再详细解释一下吗？')
  await submit(phone)
  await expect(dialog.locator('.provider-reference')).toContainText('红球03提供了一个小奇数')
  await expect(dialog.locator('.provider-reference')).not.toContainText('蓝球 01')
  await button(dialog, '取消').click()
  await button(chat(phone), '结束临时对话').click()
  await expect(button(chat(phone), '临时对话')).toBeVisible()
  await blockedEdit(phone, redQuestion, '没有可引用的候选号')
  await resume(phone, 3)
  await expect(chat(phone).locator('.chat-answer')).toHaveCount(4)
  await expect(cards(phone).last().locator('.ball')).toHaveText(blueChange.next)
  // Explicitly quoting the oldest ticket overrides the default latest ticket.
  await button(cards(phone).first(), '追问').click()
  await input(phone).fill('不要红球03')
  await submit(phone)
  await expect(dialog.locator('.provider-reference')).toContainText(original.answer)
  await expect(dialog.locator('.provider-edit')).toHaveText('换掉红球 03，其余号码不变。')
  await button(dialog, '取消').click()
  await close(phone)
  await fixture('cutoff')
  await refresh(phone, '2026143')
  await open(phone)
  await resume(phone, 3)
  await expect(chat(phone).locator('.chat-follow')).toHaveCount(0)
  await blockedEdit(phone, redQuestion, '没有可引用的候选号')
  await close(phone)
  await logout(phone)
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
