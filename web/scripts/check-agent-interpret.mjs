// Isolated local fixture only. The model transport is intercepted by the Python runner.
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { chromium, expect, webkit } from '@playwright/test'

const [engine, origin, ...extra] = process.argv.slice(2)
const marker = process.env.SHICAI_L05_FIXTURE
if (extra.length || !['chrome', 'webkit'].includes(engine) || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) ||
    !/^[a-f0-9]{32}$/.test(marker)) throw new Error('Run tests.check_live_questions --interpret')
const button = (root, name) => root.getByRole('button', { name, exact: true })
const dialog = (page, name) => page.getByRole('dialog', { name, exact: true })
const path = '/api/v1/me/conversations/'
const installed = existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
await mkdir('test-results', { recursive: true })
const browser = engine === 'webkit' ? await webkit.launch() :
  await chromium.launch({ channel: installed ? 'chrome' : undefined })

async function exercise(mobile) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 360, height: 800 } : { width: 1440, height: 900 },
    hasTouch: mobile, isMobile: mobile, serviceWorkers: 'block',
  })
  const page = await context.newPage()
  page.setDefaultTimeout(12000)
  const errors = [], plans = [], runs = []
  context.on('weberror', () => errors.push('page error'))
  let ready = false
  await context.route('**/*', route => {
    const req = route.request()
    const url = new URL(req.url())
    const dest = url.pathname === path + 'plan' ? plans : url.pathname === path + 'suggest' ? runs : null
    if (url.origin !== origin || (req.method() !== 'GET' && !(ready && dest && req.method() === 'POST'))) {
      errors.push('unexpected request')
      return route.abort()
    }
    if (dest) dest.push(req.postDataJSON())
    return route.continue()
  })
  const chat = dialog(page, '拾彩选号助手')
  const consent = dialog(page, '确认 AI 理解条件')
  const review = dialog(page, '确认选号条件')
  const notice = chat.locator('.chat-notice')
  const field = chat.getByRole('textbox', { name: '输入选号指令' })
  const repair = consent.getByTestId('plan-repair')
  const mode = chat.getByLabel('回答模式')
  const prompt = '来两注，按近18期看，红球每注三个奇数，蓝球别撞车。'
  const screenshot = 'test-results/ai16-' + engine + (mobile ? '-mobile' : '-desktop')
  const open = async text => {
    await field.fill(text)
    await button(chat, 'AI 理解条件').click()
  }
  async function confirm(text, allowRepair = false, status = 200) {
    await open(text)
    await expect(consent).toContainText('最多请求 1 次')
    await expect(consent.locator('.provider-question')).toHaveText(text)
    await expect(repair).not.toBeChecked()
    if (allowRepair) {
      await repair.check()
      await expect(consent).toContainText('最多请求 2 次')
      await expect(consent).toContainText('¥0.065536')
      expect(await consent.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    }
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + path + 'plan'),
      button(consent, '确认理解条件').click(),
    ])
    expect(response.status()).toBe(status)
    expect(plans.at(-1)).toEqual({
      message: text, provider_consent: 'deepseek', plan_consent: true, agent_mode: 'smart',
      ...(allowRepair && { repair_consent: true }),
    })
    return response.json()
  }

  async function reject(text) {
    expect((await confirm(text, false, 502)).error?.code).toBe('INVALID_SUGGESTION')
    await expect(notice).toContainText('未能核实')
    await expect(field).toHaveValue(text)
    await expect(review).not.toBeVisible()
  }

  async function clarify(text, reason, hint, count) {
    expect(await confirm(text, true)).toMatchObject({
      status: 'clarify', spec: null, periods: null, evidence: [], requests: 2, repair_reason: reason,
    })
    for (const part of ['DeepSeek 2 次', hint, '未生成号码']) await expect(notice).toContainText(part)
    await expect(field).toHaveValue(text)
    await expect(review).not.toBeVisible()
    await expect(chat.getByTestId('solve-evidence')).toHaveCount(count)
    expect(runs).toHaveLength(count)
  }

  async function generate(spec) {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + path + 'suggest'),
      button(review, '本机生成').click(),
    ])
    expect(response.status()).toBe(200)
    const reply = await response.json()
    const local = runs.at(-1).suggestion
    expect(local.solve_spec).toEqual(spec)
    expect(local.message).toBe('')
    for (const key of ['provider_consent', 'agent_mode', 'plan_consent', 'repair_consent', 'repair_reason',
                       'evidence', 'interpretation', 'verified_rules', 'feedback']) {
      expect(local).not.toHaveProperty(key)
    }
    expect(reply.result.solve_result).toMatchObject({ spec, requests: 0 })
    expect(reply.result.candidates).toHaveLength(spec.count)
    return reply
  }

  async function checkOrder(tickets, index = -1) {
    const rows = chat.locator('.chat-reply').nth(index).locator('.batch-ticket')
    await expect(rows.locator('.batch-index')).toHaveText(['01', '02'])
    for (const [i, ticket] of tickets.entries()) {
      const digits = [...ticket.reds, ticket.blue].map(n => String(n).padStart(2, '0'))
      await expect(rows.nth(i).locator('.ball')).toHaveText(digits)
    }
  }

  try {
    const landing = await page.goto(origin)
    expect(await landing.headerValue('X-Shicai-Offline')).toBe(marker)
    ready = true
    await expect(page.locator('.assistant-summary')).toContainText('今日余 ¥')
    await button(page, '选号助手').click()
    await open('仅在本机，帮我选三注')
    await expect(notice).toContainText('留在本机')
    await expect(consent).not.toBeVisible()
    await mode.selectOption('quick')
    await open(prompt)
    await expect(consent).toContainText('最多请求 1 次')
    await expect(repair).toHaveCount(0)
    await button(consent, '取消').click()
    await mode.selectOption('deep')
    await open(prompt)
    await expect(repair).not.toBeChecked()
    await repair.check()
    await expect(consent).toContainText('最多请求 2 次')
    await expect(consent).toContainText('¥0.114688')
    await button(consent, '取消').click()
    await mode.selectOption('smart')
    await open(prompt)
    await expect(repair).not.toBeChecked()
    await repair.check()
    await page.screenshot({ path: screenshot + '-consent.png' })
    await button(consent, '取消').click()
    expect(plans).toHaveLength(0)
    await expect(field).toHaveValue(prompt)
    expect((await confirm('给我搭一组，想匀一点')).status).toBe('clarify')
    await expect(notice).toContainText('未生成号码')
    await reject('一注，保证能中大奖')
    await reject('帮我选一注，保留红球08和17，蓝球随意')
    await confirm(prompt)
    await expect(review.getByTestId('plan-evidence').locator('li')).toHaveCount(2)
    await expect(review).toContainText('原话「蓝球别撞车」')
    await expect(review).toContainText('已核实 18 期')
    await expect(review.getByRole('checkbox')).toHaveCount(0)
    expect(await review.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.screenshot({ path: screenshot + '-review.png' })
    await button(review, '取消').click()
    await expect(field).toHaveValue(prompt)
    expect(runs).toHaveLength(0)
    const plan = await confirm(prompt)
    expect(plan).not.toHaveProperty('requests')
    expect(plan).not.toHaveProperty('repair_reason')
    await expect(review.getByTestId('plan-by-ticket')).toHaveCount(0)
    const { result } = await generate(plan.spec)
    expect(result.statistics.sample_size).toBe(18)
    expect(new Set(result.candidates.map(ticket => ticket.blue)).size).toBe(2)
    for (const t of result.candidates) expect(t.reds.filter(n => n % 2)).toHaveLength(3)
    await expect(chat.locator('.chat-reply .ball')).toHaveCount(14)
    await expect(chat.getByTestId('solve-evidence')).toHaveCount(1)
    await button(chat, '会话历史').click()
    await button(dialog(page, '会话历史'), '继续对话第1项').click()
    await expect(chat.locator('.chat-reply .ball')).toHaveCount(14)
    await expect(chat).not.toContainText(prompt)
    expect(runs).toHaveLength(1)
    expect(plans).toHaveLength(5)

    // Same number, opposite rules, different tickets. A swapped scope must
    // fail even though the proposed rules and their individual values are legal.
    const swapped = '请给我两注，第一注保留红球23，第二注排除红球23，两注蓝球不同。'
    await reject(swapped)
    await expect(chat.getByTestId('solve-evidence')).toHaveCount(1)
    expect(runs).toHaveLength(1)

    const scoped = '请给我两注，第一注保留红球18，第二注排除红球18，两注蓝球不同。'
    const accepted = await confirm(scoped)
    const spec = { count: 2, rules: [
      { kind: 'keep_red', target: 1, values: [18], soft: false },
      { kind: 'avoid_red', target: 2, values: [18], soft: false },
      { kind: 'distinct_blue', target: 0, values: [], soft: false },
    ] }
    const evidence = ['第一注保留红球18', '第二注排除红球18', '两注蓝球不同']
    expect(accepted).toMatchObject({ status: 'ready', spec, periods: null, evidence })
    const lines = review.getByTestId('plan-evidence').locator('li')
    await expect(lines).toHaveCount(3)
    await expect(lines).toContainText(['第 1 注 · 保留红球 18', '第 2 注 · 排除红球 18', '整组 · 蓝球各不相同'])
    await expect(lines.locator('.plan-source')).toHaveText(evidence.map(text => '原话「' + text + '」'))
    const byTicket = review.getByTestId('plan-by-ticket')
    const rows = byTicket.locator('dl > div')
    await expect(rows.first()).not.toBeVisible()
    await byTicket.locator('summary').click()
    await expect(rows.locator('dt')).toHaveText(['第 1 注', '第 2 注', '整组'])
    await expect(rows.locator('dd')).toHaveText(['必须保留红球 18', '必须排除红球 18', '必须蓝球各不相同'])
    await byTicket.scrollIntoViewIfNeeded()
    await expect(byTicket).toBeInViewport({ ratio: 1 })
    expect(await byTicket.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await expect(review.getByRole('checkbox')).toHaveCount(0)
    expect(await review.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.screenshot({ path: screenshot + '-scope.png' })
    expect(runs).toHaveLength(1)
    const { result: solved, conversation } = await generate(spec)
    expect(solved.solve_result.met).toEqual([true, true, true])
    const tickets = solved.candidates
    expect(tickets[0].reds).toContain(18)
    expect(tickets[1].reds).not.toContain(18)
    expect(tickets[0].blue).not.toBe(tickets[1].blue)
    await expect(chat.getByTestId('solve-evidence')).toHaveCount(2)
    await checkOrder(tickets)

    // Drop all in-memory cards. A restored ticket must keep its own index,
    // even when the same red number meant different things on the two rows.
    await page.reload()
    await button(page, '选号助手').click()
    await button(chat, '会话历史').click()
    const [archived] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + path + conversation.id),
      button(dialog(page, '会话历史'), '继续对话第1项').click(),
    ])
    const archive = await archived.json()
    expect(archive.turns).toHaveLength(2)
    const saved = archive.turns.at(-1)
    expect(saved.result.solve_result.spec).toEqual(spec)
    expect(saved.result.candidates).toEqual(tickets)
    expect(saved.result.plan.ticket_ids).toEqual(solved.plan.ticket_ids)
    expect(saved.suggestion.message).toBe('')
    for (const text of [swapped, scoped, ...evidence]) expect(JSON.stringify(archive)).not.toContain(text)
    await expect(chat.getByTestId('solve-evidence')).toHaveCount(2)
    await expect(chat).not.toContainText(scoped)
    await checkOrder(tickets)
    const restored = chat.getByTestId('solve-evidence').last()
    await restored.getByText('查看逐项核验').click()
    await expect(restored.locator('.solve-values')).toHaveText(['第 1 注 · 含红 18', '第 2 注 · 均未选入'])
    expect(runs).toHaveLength(2)
    expect(plans).toHaveLength(7)

    // Opt-in is per question. A good first answer needs no second request.
    expect(await confirm(prompt, true)).toMatchObject({ status: 'ready', requests: 1, repair_reason: null })
    await expect(review).toContainText('DeepSeek 1 次')
    await expect(review).not.toContainText('已纠错')
    await button(review, '取消').click()

    // The second failed interpretation cannot lead to a third request,
    // partially applied rules, another local generation, or a saved turn.
    const unresolved = '配两注，第一注保留红球13，第二注排除红球13，蓝球各不相同。'
    await clarify(unresolved, 'target', '注序', 2)
    await page.screenshot({ path: screenshot + '-clarify.png' })

    const corrected = '配两注，第一注保留红球27，第二注排除红球27，蓝球各不相同。'
    const proposal = await confirm(corrected, true)
    const correctedSpec = { count: 2, rules: [
      { kind: 'keep_red', target: 1, values: [27], soft: false },
      { kind: 'avoid_red', target: 2, values: [27], soft: false },
      { kind: 'distinct_blue', target: 0, values: [], soft: false },
    ] }
    expect(proposal).toMatchObject({ status: 'ready', requests: 2, repair_reason: 'target', spec: correctedSpec })
    for (const text of ['DeepSeek 2 次', '已纠错', '注序']) await expect(review).toContainText(text)
    await expect(lines).toContainText(['第 1 注 · 保留红球 27', '第 2 注 · 排除红球 27', '整组 · 蓝球各不相同'])
    await expect(review.getByRole('checkbox')).toHaveCount(0)
    expect(await review.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.screenshot({ path: screenshot + '-corrected.png' })
    expect(runs).toHaveLength(2)
    const { result: localResult } = await generate(correctedSpec)
    expect(localResult.solve_result.met).toEqual([true, true, true])
    expect(localResult.candidates[0].reds).toContain(27)
    expect(localResult.candidates[1].reds).not.toContain(27)
    expect(localResult.candidates[0].blue).not.toBe(localResult.candidates[1].blue)
    await expect(chat.getByTestId('solve-evidence')).toHaveCount(3)
    await checkOrder(localResult.candidates)
    expect(plans).toHaveLength(10)
    expect(runs).toHaveLength(3)

    // Both replies refer to the correct ticket and number. The second
    // fixes the colour alone, and still must not turn "尽量" into "必须".
    const wrongColor = '来两注，第一注必须保留红球09，第二注尽量排除蓝球07。'
    await clarify(wrongColor, 'ball', '球色和球号', 3)
    await page.screenshot({ path: screenshot + '-strength.png' })

    const reversedAction = '来两注，第一注必须保留红球08，第二注尽量排除蓝球06。'
    const semantics = await confirm(reversedAction, true)
    const original = ['第一注必须保留红球08', '第二注尽量排除蓝球06']
    const requirements = { count: 2, rules: [
      { kind: 'keep_red', target: 1, values: [8], soft: false },
      { kind: 'avoid_blue', target: 2, values: [6], soft: true },
    ] }
    expect(semantics).toMatchObject({
      status: 'ready', requests: 2, repair_reason: 'ball', spec: requirements, periods: null, evidence: original,
    })
    for (const text of ['DeepSeek 2 次', '已纠错', '球色和球号']) await expect(review).toContainText(text)
    await expect(lines.locator('b')).toHaveText(['必须', '尽量'])
    await expect(lines).toContainText(['第 1 注 · 保留红球 08', '第 2 注 · 排除蓝球 06'])
    await expect(lines.locator('.plan-source')).toHaveText(original.map(text => '原话「' + text + '」'))
    await byTicket.locator('summary').click()
    await expect(rows.locator('dd')).toHaveText(['必须保留红球 08', '尽量排除蓝球 06'])
    expect(await review.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.screenshot({ path: screenshot + '-semantics.png' })
    expect(runs).toHaveLength(3)

    const { result: chosen } = await generate(requirements)
    const [first, second] = chosen.candidates
    expect(first.reds).toContain(8)
    const avoided = second.blue !== 6
    expect(chosen.solve_result.met).toEqual([true, avoided])
    await expect(chat.getByTestId('solve-evidence')).toHaveCount(4)
    await checkOrder(chosen.candidates)
    const checked = chat.getByTestId('solve-evidence').last()
    await expect(checked).toContainText('已核验 2 项条件 · 本机免费')
    await checked.getByText('查看逐项核验').click()
    await expect(checked.locator('.solve-rules b')).toHaveText(['必须', '尽量'])
    await expect(checked.locator('.solve-values')).toHaveText([
      '第 1 注 · 含红 08', '第 2 注 · 蓝 ' + String(second.blue).padStart(2, '0'),
    ])
    await expect(checked.locator('.solve-ok, .solve-failed')).toHaveText(['已满足', avoided ? '已满足' : '未满足'])
    await expect(checked.locator('.solve-missed')).toHaveCount(avoided ? 0 : 1)

    await button(chat, '会话历史').click()
    const [updated] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + path + conversation.id),
      button(dialog(page, '会话历史'), '继续对话第1项').click(),
    ])
    const history = await updated.json()
    expect(history.turns).toHaveLength(4)
    expect(history.turns.at(-2).result.solve_result.spec).toEqual(correctedSpec)
    expect(history.turns.at(-2).result.candidates).toEqual(localResult.candidates)
    expect(history.turns.at(-2).suggestion.message).toBe('')
    expect(history.turns.at(-1).result.solve_result.spec).toEqual(requirements)
    expect(history.turns.at(-1).result.candidates).toEqual(chosen.candidates)
    expect(history.turns.at(-1).suggestion.message).toBe('')
    for (const text of [corrected, unresolved, ...proposal.evidence, reversedAction, ...original, wrongColor,
      '第一注必须保留红球09', '第二注尽量排除蓝球07', 'repair_reason', 'repair_consent', 'verified_rules']) {
      expect(JSON.stringify(history)).not.toContain(text)
    }
    await checkOrder(localResult.candidates, -2)
    await checkOrder(chosen.candidates)
    expect(plans).toHaveLength(12)
    expect(runs).toHaveLength(4)
    expect(errors).toEqual([])
  } catch (error) {
    await page.screenshot({ path: screenshot + '-failure.png' })
    throw error
  } finally {
    await context.close()
  }
}

try {
  await exercise(false)
  await exercise(true)
  console.log(engine + ' AI13–16 consent, scope, semantics, correction, clarification, local solution, history and viewport passed')
} finally {
  await browser.close()
}
