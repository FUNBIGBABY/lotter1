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
  const workflow = review.getByTestId('plan-workflow')
  const lines = review.getByTestId('plan-evidence').locator('li')
  const notice = chat.locator('.chat-notice')
  const field = chat.getByRole('textbox', { name: '输入选号指令' })
  const repair = consent.getByTestId('plan-repair')
  const mode = chat.getByLabel('回答模式')
  const prompt = '来两注，按近18期看，红球每注三个奇数，蓝球别撞车。'
  const half = '来两注，按近18期看，红球每注奇数恰好占一半，蓝球别撞车。'
  const different = '来两注，按近18期看，红球每注三个奇数，蓝球别挑到相同的。'
  const screenshot = 'test-results/ai23-' + engine + (mobile ? '-mobile' : '-desktop')
  // Saved ticket plans have their own numeric revision. Only the temporary
  // repair revision is a string and must never leave the server.
  const internal = /"(?:patch|tasks|edits|feedback|keep_known|fix_known|recheck)":|"revision":"/
  const open = async text => {
    await field.fill(text)
    await button(chat, 'AI 理解条件').click()
  }
  async function confirm(text, allowRepair = false, status = 200) {
    await open(text)
    await expect(consent).toContainText('最多请求 1 次')
    await expect(consent).toContainText('随原话一起交给 DeepSeek')
    await expect(consent.locator('.provider-question')).toHaveText(text)
    await expect(repair).not.toBeChecked()
    if (allowRepair) {
      await repair.check()
      await expect(consent).toContainText('最多请求 2 次')
      await expect(consent).toContainText('¥0.065536')
      await expect(consent).toContainText('能定位时只修正出错项')
      await expect(consent).toContainText('再核对全部条件')
      expect(await consent.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    }
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + path + 'plan'),
      button(consent, '确认理解条件').click(),
    ])
    expect(response.status()).toBe(status)
    expect(plans.at(-1)).toEqual({
      message: text, provider_consent: 'deepseek', plan_consent: true, agent_mode: 'smart',
      include_workflow: true, include_review: true, include_gaps: true, include_failure: true,
      ...(allowRepair && { repair_consent: true }),
    })
    const reply = await response.json()
    expect(JSON.stringify(reply)).not.toMatch(internal)
    if (status === 200 && reply.status !== 'clarify') expect(reply).toMatchObject({ gaps: [], failure: null })
    if (status === 200 && reply.status !== 'ready') expect(reply.review).toBeNull()
    return reply
  }

  async function checkReview(plan, rules, quotes, pending = -1) {
    // Facts follow the user's sentence order. The proposal may have a
    // different order, so verify the annotations on the displayed rows too.
    const facts = rules.map((rule, i) => ({ rule, quote: quotes[i] })).filter((_, i) => i !== pending)
    expect(plan.review).toEqual({ facts, complete: pending === -1 })
    expect(plan.evidence).toEqual(expect.arrayContaining(quotes))
    await expect(lines.locator('.plan-source')).toHaveText(plan.evidence.map(q => '原话「' + q + '」'))
    const markers = review.getByTestId('plan-focus')
    await expect(markers).toHaveCount(pending === -1 ? 0 : 1)
    if (pending !== -1) {
      const focus = lines.nth(plan.evidence.indexOf(quotes[pending])).getByTestId('plan-focus')
      await expect(focus).toHaveText('请重点核对')
      await focus.scrollIntoViewIfNeeded()
      await expect(focus).toBeInViewport({ ratio: 1 })
      await expect(button(review, '本机生成')).toBeEnabled()
      expect(await review.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    }
  }

  async function checkWorkflow(plan, steps) {
    expect(plan.workflow).toEqual({ steps, need: null })
    await expect(workflow).toContainText('本机执行计划 · 确认后开始')
    if (!steps.includes('sample') && !steps.includes('previous')) await expect(review).toContainText('开奖统计不参与筛选')
    const items = workflow.locator('ol > li')
    await expect(items).toHaveCount(steps.length)
    expect(await items.evaluateAll(nodes => nodes.map(node => node.dataset.step))).toEqual(steps)
    await expect(items.last()).toHaveText('逐项核验（共 ' + plan.spec.rules.length + ' 项）')
    expect(await workflow.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  }

  async function reject(text) {
    expect((await confirm(text, false, 502)).error?.code).toBe('INVALID_SUGGESTION')
    await expect(notice).toContainText('未能核实')
    await expect(field).toHaveValue(text)
    await expect(review).not.toBeVisible()
  }

  async function clarify(text, need, hint, count, { reason = null, failure = null, requests = 1 } = {}) {
    expect(await confirm(text, true)).toMatchObject({
      status: 'clarify', spec: null, periods: null, evidence: [], requests, repair_reason: reason, failure,
      workflow: { steps: [], need },
    })
    for (const part of ['DeepSeek ' + requests + ' 次', hint, '未生成号码']) await expect(notice).toContainText(part)
    if (failure) {
      await expect(notice).toContainText('输入已保留')
      await expect(notice).not.toContainText(/请写明|请补齐每条要求|NEVER_DISPLAY/)
      expect(await chat.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    }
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
    expect(JSON.stringify(runs.at(-1))).not.toMatch(internal)
    for (const key of ['provider_consent', 'agent_mode', 'plan_consent', 'repair_consent', 'repair_reason',
                       'evidence', 'interpretation', 'verified_rules', 'feedback', 'planning', 'include_workflow',
                       'workflow']) {
      expect(local).not.toHaveProperty(key)
    }
    expect(JSON.stringify(runs.at(-1))).not.toMatch(/"(?:include_failure|failure|include_gaps|gaps|include_review|review|quote|facts|focus)":/)
    expect(reply.result.solve_result).toMatchObject({ spec, requests: 0 })
    expect(reply.result.candidates).toHaveLength(spec.count)
    return reply
  }

  async function checkOrder(tickets, index = -1) {
    const rows = chat.locator('.chat-reply').nth(index).locator('.batch-ticket')
    await expect(rows.locator('.batch-index')).toHaveText(tickets.map((_, i) => String(i + 1).padStart(2, '0')))
    for (const [i, ticket] of tickets.entries()) {
      const digits = [...ticket.reds, ticket.blue].map(n => String(n).padStart(2, '0'))
      await expect(rows.nth(i).locator('.ball')).toHaveText(digits)
    }
  }

  try {
    const [drawReply, landing] = await Promise.all([
      page.waitForResponse(r => r.url().startsWith(origin + '/api/v1/draws?')),
      page.goto(origin),
    ])
    expect(await landing.headerValue('X-Shicai-Offline')).toBe(marker)
    const { draws } = await drawReply.json()
    const verified = draws.filter(d => d.result_state === 'verified')
    expect(verified).toHaveLength(100)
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
    const partial = '帮我选一注，保留红球08和17，蓝球随意'
    expect(await confirm(partial)).toMatchObject({
      status: 'clarify', spec: null, failure: 'verification', gaps: ['保留红球08和17'],
    })
    await expect(notice.getByTestId('plan-gap')).toHaveText('「保留红球08和17」')
    await expect(field).toHaveValue(partial)
    await expect(review).not.toBeVisible()
    // Identical plans do not imply identical evidence. The literal version
    // is fully checked. Its two paraphrases each need attention on one row.
    const common = { count: 2, rules: [
      { kind: 'odd', target: 0, values: [3], soft: false },
      { kind: 'distinct_blue', target: 0, values: [], soft: false },
    ] }
    const clear = await confirm(prompt)
    expect(clear).toMatchObject({ status: 'ready', spec: common, periods: 18 })
    await checkWorkflow(clear, ['sample', 'solve', 'verify'])
    await checkReview(clear, common.rules, ['红球每注三个奇数', '蓝球别撞车'])
    await expect(lines).toHaveCount(2)
    await expect(review).toContainText('原话「蓝球别撞车」')
    await expect(review).toContainText('已核实 18 期')
    await expect(review.getByRole('checkbox')).toHaveCount(0)
    expect(await review.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.screenshot({ path: screenshot + '-review.png' })
    await button(review, '取消').click()
    await expect(field).toHaveValue(prompt)
    expect(runs).toHaveLength(0)
    const plan = await confirm(half)
    expect(plan).toMatchObject({ status: 'ready', spec: common, periods: 18, evidence: ['红球每注奇数恰好占一半', '蓝球别撞车'] })
    await checkReview(plan, common.rules, plan.evidence, 0)
    expect(plan).not.toHaveProperty('requests')
    expect(plan).not.toHaveProperty('repair_reason')
    await expect(review.getByTestId('plan-by-ticket')).toHaveCount(0)
    await page.screenshot({ path: screenshot + '-focus.png' })
    expect(runs).toHaveLength(0)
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
    await expect(chat).not.toContainText(half)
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
    await checkWorkflow(accepted, ['solve', 'verify'])
    await checkReview(accepted, spec.rules, evidence)
    await expect(lines).toHaveCount(3)
    await expect(lines).toContainText(['第 1 注 · 保留红球 18', '第 2 注 · 排除红球 18', '整组 · 蓝球各不相同'])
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
    const single = await confirm(different, true)
    expect(single).toMatchObject({
      status: 'ready', requests: 1, repair_reason: null, spec: common, periods: 18,
      evidence: ['红球每注三个奇数', '蓝球别挑到相同的'],
    })
    await checkReview(single, common.rules, single.evidence, 1)
    await expect(review).toContainText('DeepSeek 1 次')
    await expect(review).not.toContainText('已纠错')
    await button(review, '取消').click()
    await expect(field).toHaveValue(different)
    expect(runs).toHaveLength(2)

    // The second failed interpretation cannot lead to a third request,
    // partially applied rules, another local generation, or a saved turn.
    const unresolved = '配两注，第一注保留红球13，第二注排除红球13，蓝球各不相同。'
    const unverified = '纠错后仍有条件未能核实'
    await clarify(unresolved, 'conditions', unverified, 2, { requests: 2, reason: 'target', failure: 'verification' })
    await expect(notice.getByTestId('plan-gap')).toHaveText('「第二注排除红球13」')
    await page.screenshot({ path: screenshot + '-clarify.png' })

    const corrected = '配两注，第一注保留红球27，第二注排除红球27，蓝球各不相同。'
    const proposal = await confirm(corrected, true)
    const correctedSpec = { count: 2, rules: [
      { kind: 'keep_red', target: 1, values: [27], soft: false },
      { kind: 'avoid_red', target: 2, values: [27], soft: false },
      { kind: 'distinct_blue', target: 0, values: [], soft: false },
    ] }
    expect(proposal).toMatchObject({
      status: 'ready', requests: 2, repair_reason: 'target', spec: correctedSpec,
      evidence: ['第一注保留红球27', '第二注排除红球27', '蓝球各不相同'],
    })
    await checkReview(proposal, correctedSpec.rules, ['第一注保留红球27', '第二注排除红球27', '蓝球各不相同'])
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
    await clarify(wrongColor, 'conditions', unverified, 3, { requests: 2, reason: 'ball', failure: 'verification' })
    await expect(notice.getByTestId('plan-gap')).toHaveText('「第二注尽量排除蓝球07」')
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
    await checkReview(semantics, requirements.rules, original)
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
    expect(plans).toHaveLength(12)
    expect(runs).toHaveLength(4)

    // No repair is appropriate when only the user can resolve the request.
    const missing = [
      ['来两注，第三注保留红球12。', 'count', '请写明要生成几注'],
      ['帮我配两注，避开08。', 'ball', '请写明红球或蓝球'],
    ]
    for (const [text, need, hint] of missing) await clarify(text, need, hint, 4)
    await page.screenshot({ path: screenshot + '-need.png' })

    const task = '帮我选两注，参考最近20期，避开上期，每注至少两个红球出现至少8次，两注蓝球不同。'
    const arranged = await confirm(task, true)
    expect(arranged).toMatchObject({ status: 'ready', requests: 1, repair_reason: null, periods: 20, spec: { count: 2 } })
    await checkWorkflow(arranged, ['sample', 'previous', 'frequency', 'solve', 'verify'])
    await expect(workflow.locator('ol > li')).toContainText([
      '取样 20 期', '核对避开上期的要求', '按样本查红球频次', '生成 2 注', '逐项核验',
    ])
    const expected = [
      { kind: 'avoid_previous', target: 0, values: [], soft: false },
      { kind: 'frequency', target: 0, values: [2, 8], soft: false },
      { kind: 'distinct_blue', target: 0, values: [], soft: false },
    ]
    const sources = ['避开上期', '每注至少两个红球出现至少8次', '两注蓝球不同']
    expect(arranged.spec.rules).toHaveLength(expected.length)
    expect(arranged.spec.rules).toEqual(expect.arrayContaining(expected))
    await checkReview(arranged, expected, sources)
    for (const [index, rule] of arranged.spec.rules.entries()) {
      const source = sources[expected.findIndex(item => item.kind === rule.kind)]
      expect(arranged.evidence[index]).toBe(source)
    }
    await expect(review).toContainText('已核实 20 期')
    await expect(review.getByRole('checkbox')).toHaveCount(0)
    expect(await review.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.screenshot({ path: screenshot + '-workflow.png' })
    expect(runs).toHaveLength(4)

    // Check against the independent two-source draw fixture, including both
    // the frequency threshold and the actual numbers shown for each ticket.
    const { result: batch } = await generate(arranged.spec)
    const previous = { reds: [4, 10, 15, 19, 21, 33], blue: 4 }
    const frequent = [1, 4, 5, 10, 16, 33]
    const occasional = [3, 6, 9, 12, 14, 15, 19, 21, 23, 28, 30, 32]
    const counts = Array.from({ length: 33 }, (_, i) => frequent.includes(i + 1) ? 10 : occasional.includes(i + 1) ? 5 : 0)
    expect(batch.statistics).toMatchObject({ sample_size: 20, red_counts: counts })
    expect(batch.solve_result).toMatchObject({ previous, met: [true, true, true] })
    expect(batch.candidates[0].blue).not.toBe(batch.candidates[1].blue)
    const shown = batch.candidates.map(({ reds, blue }, index) => {
      expect(blue).not.toBe(previous.blue)
      expect(reds.some(n => previous.reds.includes(n))).toBe(false)
      const hits = reds.filter(n => counts[n - 1] >= 8)
      expect(hits.length).toBeGreaterThanOrEqual(2)
      return '第 ' + (index + 1) + ' 注 · ' + hits.map(n => '红 ' + String(n).padStart(2, '0') + '（10 次）').join('、')
    })
    await expect(chat.getByTestId('solve-evidence')).toHaveCount(5)
    await checkOrder(batch.candidates)
    await expect(checked).toContainText('已核验 3 项条件 · 本机免费')
    await checked.getByText('查看逐项核验').click()
    const frequency = checked.locator('.solve-rules li').filter({ hasText: '已核实 20 期' })
    await expect(frequency.locator('.solve-values span')).toHaveText(shown)
    await expect(checked.locator('.solve-ok')).toHaveCount(3)
    await frequency.scrollIntoViewIfNeeded()
    await page.screenshot({ path: screenshot + '-frequency.png' })

    // A valid rule set for part of the question must not hide an uncited request.
    const lost = '来两注，蓝球不同，红色的奇偶给我平分一下。'
    const completed = await confirm(lost, true)
    expect(completed).toMatchObject({ status: 'ready', requests: 2, repair_reason: 'evidence', gaps: [] })
    expect(completed.spec.rules).toEqual(expect.arrayContaining(common.rules))
    await expect(review.getByTestId('plan-focus')).toHaveCount(1)
    await button(review, '取消').click()
    const again = '来两注，蓝球不同，红色的奇偶帮忙对半分。'
    const missed = { requests: 2, reason: 'evidence', failure: 'verification' }
    // Same wording and edits, but a new request. Replaying the cancelled
    // task's valid patch must not reproduce its ready preview.
    await clarify(lost, 'conditions', unverified, 5, missed)
    await expect(notice.getByTestId('plan-gap')).toHaveText('「红色的奇偶给我平分一下」')
    await page.screenshot({ path: screenshot + '-stale.png' })
    await clarify(again, 'conditions', '以下原话未能核实', 5, missed)
    await expect(notice.getByTestId('plan-gap')).toHaveText('「红色的奇偶帮忙对半分」')
    expect(await chat.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.screenshot({ path: screenshot + '-gap.png' })
    await field.fill('来一注')
    await expect(notice.getByTestId('plan-gap')).toHaveCount(0)

    // Compare the actual tickets to the question, with counts recomputed
    // from the draw list fetched by the page before the first question.
    const sampled = '按最近12期帮我挑三注，前两注保留红球01，最后一注排除红球01，每注至少两个红球出现至少6次，蓝球各不相同。'
    const repaired = '来三注，前两注保留红球05，最后一注排除红球05，每注红球的奇偶请对半分，蓝球各不相同。'
    const regressed = repaired.replaceAll('05', '16')
    const revised = '来四注，前两注蓝球固定08，第二注蓝球改为13，后两注蓝球固定06。'
    const groups = []
    for (const [text, ball, size] of [[sampled, 1, 12], [repaired, 5, 10]]) {
      const answer = await confirm(text, true)
      const firstTry = text === sampled
      expect(answer).toMatchObject({
        status: 'ready', requests: firstTry ? 1 : 2, repair_reason: firstTry ? null : 'evidence',
        periods: firstTry ? 12 : null, spec: { count: 3 },
      })
      await checkWorkflow(answer, firstTry ? ['sample', 'frequency', 'solve', 'verify'] : ['solve', 'verify'])
      const expected = [
        { kind: 'keep_red', values: [ball], target: 1, soft: false },
        { kind: 'keep_red', values: [ball], target: 2, soft: false },
        { kind: 'avoid_red', values: [ball], target: 3, soft: false },
        { kind: 'distinct_blue', values: [], target: 0, soft: false },
        { kind: firstTry ? 'frequency' : 'odd', values: firstTry ? [2, 6] : [3], target: 0, soft: false },
      ]
      expect(answer.spec.rules).toHaveLength(expected.length)
      expect(answer.spec.rules).toEqual(expect.arrayContaining(expected))
      await byTicket.locator('summary').click()
      const n = String(ball).padStart(2, '0')
      const shared = firstTry ? '至少 2 个红球各开出至少 6 次' : '红球 3 奇 3 偶'
      await expect(rows.locator('dd')).toHaveText([
        ...['保留', '保留', '排除'].map(action => '必须' + action + '红球 ' + n + '，必须' + shared),
        '必须蓝球各不相同',
      ])
      await expect(lines.getByTestId('plan-focus')).toHaveCount(firstTry ? 0 : 1)
      expect(runs).toHaveLength(5 + groups.length)
      const { result } = await generate(answer.spec)
      const sample = verified.slice(-size)
      const reds = Array(33).fill(0), blues = Array(16).fill(0)
      for (const draw of sample) {
        for (const red of draw.reds) reds[red - 1]++
        blues[draw.blue - 1]++
      }
      expect(result).toMatchObject({
        from_issue: sample[0].code, to_issue: sample.at(-1).code,
        statistics: { sample_size: size, red_counts: reds, blue_counts: blues },
      })
      expect(new Set(result.candidates.map(t => t.blue)).size).toBe(3)
      for (const [i, t] of result.candidates.entries()) {
        expect(t.reds.includes(ball)).toBe(i < 2)
        if (firstTry) expect(t.reds.filter(r => reds[r - 1] >= 6).length).toBeGreaterThanOrEqual(2)
        else expect(t.reds.filter(r => r % 2)).toHaveLength(3)
      }
      await checkOrder(result.candidates)
      await expect(checked).toContainText('3 个不同蓝球')
      groups.push(result)
    }
    await clarify(regressed, 'conditions', unverified, 7, missed)
    await expect(notice.getByTestId('plan-gap')).toHaveText('「最后一注排除红球16」')
    await page.screenshot({ path: screenshot + '-regressed.png' })

    const changed = await confirm(revised, true)
    expect(changed).toMatchObject({ status: 'ready', requests: 1, repair_reason: null, spec: { count: 4 } })
    const choices = [8, 13, 6, 6]
    const revisedRules = choices.map((blue, i) => ({ kind: 'keep_blue', values: [blue], target: i + 1, soft: false }))
    expect(changed.spec.rules).toEqual(revisedRules)
    await checkReview(changed, revisedRules, ['前两注蓝球固定08', '第二注蓝球改为13', '后两注蓝球固定06', '后两注蓝球固定06'])
    expect(runs).toHaveLength(7)
    const { result: amended } = await generate(changed.spec)
    expect(amended.candidates.map(t => t.blue)).toEqual(choices)
    await checkOrder(amended.candidates)
    await expect(chat.getByTestId('solve-evidence')).toHaveCount(8)

    // The last response can fail at a different stage from the first.
    // Neither failure may be presented as information missing from the user.
    const blocked = '来两注，蓝球不同。'
    const malformed = '配两注，第一注保留红球24，第二注排除红球24，蓝球各不相同。'
    const format = 'AI 返回的条件格式有误'
    await clarify(blocked, 'conditions', format, 8, { reason: 'schema', failure: 'format' })
    await expect(notice).not.toContainText('纠错后')
    await clarify(malformed, 'conditions', format, 8, { requests: 2, reason: 'target', failure: 'format' })
    await expect(notice).toContainText('纠错后')
    await page.screenshot({ path: screenshot + '-format.png' })

    // Expanding a complete reference still needs an independent confirmation
    // and must preserve the facts, their evidence and the local-only execution.
    const compact = '做两注，蓝球不同，第一注保留红球06。'
    const expanded = await confirm(compact, true)
    const compactSpec = { count: 2, rules: [
      { kind: 'distinct_blue', target: 0, values: [], soft: false },
      { kind: 'keep_red', target: 1, values: [6], soft: false },
    ] }
    expect(expanded).toMatchObject({ status: 'ready', requests: 1, repair_reason: null, spec: compactSpec })
    await checkWorkflow(expanded, ['solve', 'verify'])
    await checkReview(expanded, compactSpec.rules, ['蓝球不同', '第一注保留红球06'])
    await expect(review).toContainText('DeepSeek 1 次')
    await expect(review).not.toContainText('已纠错')
    expect(runs).toHaveLength(8)
    const { result: resolved } = await generate(compactSpec)
    expect(resolved.solve_result.met).toEqual([true, true])
    expect(resolved.candidates[0].reds).toContain(6)
    expect(resolved.candidates[0].blue).not.toBe(resolved.candidates[1].blue)
    await checkOrder(resolved.candidates)
    await expect(chat.getByTestId('solve-evidence')).toHaveCount(9)

    // Only the second blue changes. The same numeric value is forbidden
    // among reds, and avoiding consecutive reds remains a preference.
    const contextual = '帮我配三注，蓝球先都定06。等等，第二注改成11。红球每注都排除11。能不出连号就更好。'
    const revision = await confirm(contextual, true)
    const byPosition = [6, 11, 6]
    const revisionSpec = { count: 3, rules: [
      ...[1, 3, 2].map(target => ({ kind: 'keep_blue', target, values: [byPosition[target - 1]], soft: false })),
      { kind: 'avoid_red', target: 0, values: [11], soft: false },
      { kind: 'run', target: 0, values: [1], soft: true },
    ] }
    expect(revision).toMatchObject({ status: 'ready', requests: 1, repair_reason: null, spec: revisionSpec, periods: null })
    await checkWorkflow(revision, ['solve', 'verify'])
    await checkReview(revision, revisionSpec.rules, [
      '蓝球先都定06', '蓝球先都定06', '蓝球先都定06。等等，第二注改成11', '红球每注都排除11', '能不出连号就更好',
    ], 4)
    await byTicket.locator('summary').click()
    await expect(rows.locator('dd')).toHaveText(byPosition.map(n =>
      '必须蓝球取 ' + String(n).padStart(2, '0') + '，必须排除红球 11，尽量红球不连号'))
    await page.screenshot({ path: screenshot + '-context.png' })
    expect(runs).toHaveLength(9)
    const { result: contextualResult } = await generate(revisionSpec)
    expect(contextualResult.candidates.map(t => t.blue)).toEqual(byPosition)
    for (const t of contextualResult.candidates) expect(t.reds).not.toContain(11)
    const noRun = contextualResult.candidates.every(t => t.reds.every(n => !t.reds.includes(n + 1)))
    expect(contextualResult.solve_result.met).toEqual([true, true, true, true, noRun])
    await checkOrder(contextualResult.candidates)
    await expect(chat.getByTestId('solve-evidence')).toHaveCount(10)

    // The antecedent supplies both values, and a later clause relaxes only
    // the second ticket. First refuse the incorrect strength without a retry.
    const relaxed = '来两注，第一注红球保留07和14，第二注也保留这两个号，第二注做不到也行。'
    const rejected = await confirm(relaxed)
    expect(rejected).toMatchObject({
      status: 'clarify', spec: null, failure: 'verification', gaps: ['第二注也保留这两个号'],
    })
    expect(rejected).not.toHaveProperty('requests')
    expect(rejected).not.toHaveProperty('repair_reason')
    await expect(notice).toContainText('DeepSeek 1 次')
    await expect(notice.getByTestId('plan-gap')).toHaveText('「第二注也保留这两个号」')
    await expect(field).toHaveValue(relaxed)
    await expect(review).not.toBeVisible()
    expect(runs).toHaveLength(10)

    const recovered = await confirm(relaxed, true)
    // Both edits for this reference form a single preference, not two
    // votes in the solver or two items in the user's checklist.
    const relaxedSpec = { count: 2, rules: [
      { kind: 'keep_red', target: 1, values: [7, 14], soft: false },
      { kind: 'keep_red', target: 2, values: [7, 14], soft: true },
    ] }
    expect(recovered).toMatchObject({
      status: 'ready', requests: 2, repair_reason: 'evidence', spec: relaxedSpec, periods: null,
    })
    await checkWorkflow(recovered, ['solve', 'verify'])
    await checkReview(recovered, relaxedSpec.rules, [
      '第一注红球保留07和14', '第一注红球保留07和14，第二注也保留这两个号，第二注做不到也行',
    ], 1)
    await expect(review).toContainText('DeepSeek 2 次')
    await expect(review).toContainText('已纠错')
    await byTicket.locator('summary').click()
    await expect(rows.locator('dd')).toHaveText(['必须保留红球 07、14', '尽量保留红球 07、14'])
    expect(runs).toHaveLength(10)
    const { result: relaxedResult } = await generate(relaxedSpec)
    expect(relaxedResult.candidates[0].reds).toEqual(expect.arrayContaining([7, 14]))
    const retained = [7, 14].every(n => relaxedResult.candidates[1].reds.includes(n))
    expect(relaxedResult.solve_result.met).toEqual([true, retained])
    await checkOrder(relaxedResult.candidates)
    await expect(chat.getByTestId('solve-evidence')).toHaveCount(11)

    await button(chat, '会话历史').click()
    const [updated] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + path + conversation.id),
      button(dialog(page, '会话历史'), '继续对话第1项').click(),
    ])
    const history = await updated.json()
    expect(JSON.stringify(history)).not.toMatch(internal)
    expect(history.turns).toHaveLength(11)
    const savedResults = [localResult, chosen, batch, ...groups, amended, resolved, contextualResult, relaxedResult]
    for (const [index, reply] of savedResults.entries()) {
      const turn = history.turns[index + 2]
      expect(turn.result.solve_result.spec).toEqual(reply.solve_result.spec)
      expect(turn.result.candidates).toEqual(reply.candidates)
      expect(turn.result.statistics).toEqual(reply.statistics)
      expect(turn.suggestion.message).toBe('')
      await checkOrder(reply.candidates, index + 2)
    }
    for (const text of [corrected, unresolved, ...proposal.evidence, reversedAction, ...original, wrongColor,
      '第一注必须保留红球09', '第二注尽量排除蓝球07', 'repair_reason', 'repair_consent', 'verified_rules',
      ...missing.map(([text]) => text), task, ...sources, 'workflow', 'planning', half, different,
      ...plan.evidence, ...single.evidence, '"review":', '"include_review":', '"quote":', '"facts":', '"focus":',
      lost, again, '红色的奇偶帮忙对半分', '"include_gaps":', '"gaps":', sampled, repaired, regressed,
      revised, ...changed.evidence, '最后一注排除红球16', '"checks":', blocked, malformed, compact,
      'NEVER_DISPLAY', '"include_failure":', '"failure":', contextual, relaxed, ...revision.evidence,
      ...recovered.evidence, ...rejected.gaps, '"linked":', '"antecedent":']) {
      expect(JSON.stringify(history)).not.toContain(text)
    }
    expect(plans).toHaveLength(28)
    expect(runs).toHaveLength(11)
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
  console.log(engine + ' AI13–23 consent, scope, local edits, stale patch, workflow, review, omissions, groups, format, context, local solution, history and viewport passed')
} finally {
  await browser.close()
}
