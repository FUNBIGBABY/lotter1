// Private temporary cluster and provider stub only. Refuse other origins and unexpected writes.
import { existsSync } from 'node:fs'
import { chromium, expect, webkit } from '@playwright/test'

const [engine, origin, flag, ...extra] = process.argv.slice(2)
const marker = process.env.SHICAI_L05_FIXTURE
if (extra.length || (flag && flag !== 'legacy') || !['chrome', 'webkit'].includes(engine) ||
    !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) || !/^[a-f0-9]{32}$/.test(marker)) {
  throw new Error('Run tests.check_live_questions --entry or --legacy-entry')
}
const legacy = flag === 'legacy'
const button = (root, name) => root.getByRole('button', { name, exact: true })
const dialog = (page, name) => page.getByRole('dialog', { name, exact: true })
const path = '/api/v1/me/conversations/'
const installed = existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
const browser = engine === 'webkit' ? await webkit.launch() :
  await chromium.launch({ channel: installed ? 'chrome' : undefined })

const texts = [
  '给我两注，每注三奇三偶。',
  '给我两注，两注都三奇三偶。',
  '给我两张，每张三奇三偶。',
  '三注蓝球原本都选04。想了想，只把中间那注换成13。三注红球都得带29。',
  '帮忙给我一注，红球固定05、19。刚才的19改为24，05照旧。蓝球排除05。',
  '把上次推荐的第二注蓝球换成13。',
  '只在本机处理，帮我选两注，每注三个奇数。',
  '只查最近20期红球08开过几次，别给我选号。',
  '来一注，锁定07，我还没想好红色还是蓝色。',
]
const grouped = '来两注，按近18期看，红球每注奇数恰好占一半，蓝球别撞车。'
const fits = async node => expect(await node.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)

async function exercise(mobile) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 360, height: 800 } : { width: 1440, height: 900 },
    hasTouch: mobile, isMobile: mobile, serviceWorkers: 'block',
  })
  const page = await context.newPage()
  page.setDefaultTimeout(12000)
  const errors = [], posts = []
  const started = performance.now()
  const stages = { entry: 0, planConsent: 0, preview: 0, delivered: 0, tickets: 0 }
  let permit, hold, key
  context.on('weberror', () => errors.push('page error'))
  await context.route('**/*', async route => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin === origin) {
      if (req.method() === 'GET') return route.continue()
      if (req.method() === 'POST' && permit && url.pathname === path + permit) {
        posts.push(permit)
        const id = req.headers()['idempotency-key']
        if (permit === 'stop') {
          expect(id).toBe(key)
          expect(req.postData()).toBeNull()
        } else {
          expect(id).toBeTruthy()
          key = id
        }
        permit = undefined
        if (hold) {
          const pending = hold
          hold = undefined
          const response = await route.fetch({ maxRedirects: 0 })
          pending.seen(response)
          await pending.resume
          await route.fulfill({ response })
          pending.done()
          return
        }
        return route.continue()
      }
    }
    errors.push('unexpected request')
    return route.abort()
  })
  const chat = dialog(page, '拾彩选号助手')
  const consent = dialog(page, '确认 AI 理解条件')
  const review = dialog(page, '确认选号条件')
  const ask = dialog(page, '确认本次 DeepSeek 请求')
  const notice = chat.locator('.chat-notice')
  const field = chat.getByRole('textbox', { name: '输入选号指令' })
  const send = button(chat, '发送指令')
  const plan = button(chat, 'AI 理解条件')
  const cards = chat.getByTestId('solve-evidence')
  const submit = async (text, via = 'click') => {
    await field.fill(text)
    await expect(send).toBeEnabled()
    if (via === 'enter') await field.press('Enter')
    else if (via === 'plan') await plan.click()
    else await send.click()
  }
  async function cancel(root, text) {
    await button(root, '取消').click()
    await expect(root).not.toBeVisible()
    await expect(field).toHaveValue(text)
  }
  async function count08(draws) {
    const hits = draws.slice(-20).filter(d => d.reds.includes(8)).length
    expect(hits).toBe(legacy ? 0 : 5)
    await expect(chat.locator('.chat-log')).toContainText('已核实 20 期')
    await expect(chat.locator('.chat-log')).toContainText('红球 08 开出 ' + hits + ' 次')
    await expect(field).toHaveValue('')
    await expect(cards).toHaveCount(0)
  }
  async function legacyCases(draws) {
    const history = '理解条件只用于新选号'
    const sends = [review, '请明确写出一次生成', ask, '追问暂时只支持一注', '当前对话没有可引用',
      '一次只改一注', '还有条件无法确认', null, ask]
    const explicit = [consent, consent, consent, history, history, history, '留在本机', '本次不选号', consent]
    for (const [i, text] of texts.entries()) {
      for (const [via, expected] of [['click', sends[i]], ['plan', explicit[i]]]) {
        await submit(text, via)
        if (!expected) await count08(draws)
        else if (typeof expected === 'string') await expect(notice).toContainText(expected)
        else await cancel(expected, text)
        stages.entry++
      }
    }
  }
  async function approve(text) {
    await expect(consent.locator('.provider-question')).toHaveText(text)
    await expect(consent).toContainText('不附带聊天记录')
    await expect(consent).toContainText('最多请求 1 次')
    await expect(consent.getByTestId('plan-repair')).not.toBeChecked()
    await fits(consent)
    stages.entry++
    stages.planConsent++
    permit = 'plan'
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + path + 'plan'),
      button(consent, '确认理解条件').dblclick(),
    ])
    expect(response.request().postDataJSON()).toEqual({
      message: text, provider_consent: 'deepseek', plan_consent: true, agent_mode: 'smart',
      include_workflow: true, include_review: true, include_gaps: true, include_failure: true,
    })
    expect(response.status()).toBe(200)
    return response.json()
  }
  async function generate(count) {
    const before = await cards.count()
    await expect(review).toContainText('本机求解 · ' + count + ' 注')
    await fits(review)
    stages.preview++
    permit = 'suggest'
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + path + 'suggest'),
      button(review, '本机生成').dblclick(),
    ])
    expect(response.status()).toBe(200)
    const sent = response.request().postDataJSON().suggestion
    expect(sent.message).toBe('')
    expect(sent.provider_consent).toBeUndefined()
    expect(sent.agent_mode).toBeUndefined()
    const { result } = await response.json()
    expect(result.solve_result).toMatchObject({ requests: 0, spec: sent.solve_spec })
    await expect(dialog(page, 'DeepSeek 预算详情')).not.toBeVisible()
    await expect(cards).toHaveCount(before + 1)
    await expect(cards.last()).toContainText('本机免费')
    const balls = chat.locator('.chat-reply').last().locator(count > 1 ? '.batch-ticket .ball' : '.numbers .ball')
    await expect(balls).toHaveCount(7 * count)
    const digits = (await balls.allTextContents()).map(Number)
    const tickets = Array.from({ length: count }, (_, i) => ({
      reds: digits.slice(i * 7, i * 7 + 6), blue: digits[i * 7 + 6],
    }))
    for (const { reds, blue } of tickets) {
      expect(new Set(reds).size).toBe(6)
      expect(reds.every(n => n > 0 && n <= 33) && blue > 0 && blue <= 16).toBe(true)
    }
    expect(tickets).toEqual(result.candidates ?? [result.candidate])
    await expect(field).toHaveValue('')
    await fits(chat.locator('.chat-log'))
    return tickets
  }
  async function stop() {
    // Hold a real, already paid (fixture) response until after the user
    // cancels. Even this late result cannot open the generation dialog.
    await submit(grouped)
    const seen = Promise.withResolvers(), resume = Promise.withResolvers(), done = Promise.withResolvers()
    hold = { seen: seen.resolve, resume: resume.promise, done: done.resolve }
    permit = 'plan'
    await button(consent, '确认理解条件').click()
    const delayed = await seen.promise
    expect((await delayed.json()).status).toBe('ready')
    await expect(field).not.toBeEditable()
    await expect(send).toBeDisabled()
    permit = 'stop'
    await Promise.all([
      page.waitForResponse(r => r.url() === origin + path + 'stop'),
      button(chat, '停止等待').click(),
    ])
    await expect(notice).toContainText('已停止理解条件')
    resume.resolve()
    await done.promise
    await expect(field).toHaveValue(grouped)
    await expect(review).not.toBeVisible()
    await expect(cards).toHaveCount(0)
  }
  async function rollover() {
    await submit(texts[0])
    await expect(review).toBeVisible()
    // Change the fixture's public clock only. The open modal prevents a
    // manual refresh, so simulate a heartbeat after restoring a cached tab.
    const code = String(Number(await page.getByTestId('pick-row').getAttribute('data-code')) + 1)
    await page.route(origin + '/api/v1/state', async route => {
      const response = await route.fetch({ maxRedirects: 0 })
      const json = await response.json()
      const next = json.current_issue
      next.code = code
      next.draw_date = new Date(Date.parse(next.draw_date) + 2 * 86400000).toISOString().slice(0, 10)
      await route.fulfill({ response, json })
    })
    await page.route(origin + '/api/v1/draws?*', async route => {
      const response = await route.fetch({ maxRedirects: 0 })
      await route.fulfill({ response, json: { ...await response.json(), current_code: code } })
    })
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
    await expect(page.getByTestId('pick-row')).toHaveAttribute('data-code', code)
    await expect(review).not.toBeVisible()
    await expect(chat).not.toBeVisible()
    await expect(page.locator('.assistant-result')).toHaveCount(0)
  }
  async function revoked() {
    await submit(texts[3])
    await expect(consent).toBeVisible()
    const quota = origin + path + 'quota'
    // Simulate another tab consuming the available budget. The previous
    // approval must be discarded even if the user keeps the same wording.
    await page.route(quota, async route => {
      const response = await route.fetch({ maxRedirects: 0 })
      const json = await response.json()
      json.budget_available = false
      await route.fulfill({ response, json })
    })
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await expect(consent).not.toBeVisible()
    await expect(plan).toBeDisabled()
    await expect(field).toHaveValue(texts[3])
    await submit(texts[3])
    await expect(notice).toContainText('预算不足')
    await expect(notice).toContainText('本机')
    await page.unroute(quota)
    await page.route(quota, async route => {
      const response = await route.fetch({ maxRedirects: 0 })
      const json = { ...await response.json(), budget_available: true, spending: null, provider: null }
      await route.fulfill({ response, json })
    })
    await button(chat, '刷新额度').click()
    await expect(plan).toHaveCount(0)
    await submit(texts[3])
    await expect(notice).toContainText('本机')
    await expect(field).toHaveValue(texts[3])
    await page.unroute(quota)
    await button(chat, '刷新额度').click()
    await expect(plan).toBeEnabled()
    await expect(consent).not.toBeVisible()
  }
  async function newCases(draws) {
    // No writes, history changes or model calls before explicit approval.
    for (const [i, hint] of [[5, '多注方案'], [8, '球色']]) {
      await submit(texts[i], 'enter')
      await expect(notice).toContainText(hint)
      await expect(field).toHaveValue(texts[i])
      stages.entry++
      await submit(texts[i], 'plan')
      await expect(notice).toContainText(i === 5 ? '新选号' : hint)
    }
    await submit(texts[7])
    await count08(draws)
    stages.entry++
    await submit(texts[7], 'plan')
    await expect(notice).toContainText('本次不选号')
    await submit(texts[6], 'plan')
    await expect(notice).toContainText('留在本机')
    await submit(texts[6])
    await expect(review).toContainText('必须每注 · 红球 3 奇 3 偶')
    await expect(review.getByRole('checkbox')).toHaveCount(0)
    await cancel(review, texts[6])
    stages.entry++
    stages.preview++
    const privateTask = '只在本机处理，' + grouped
    for (const via of ['enter', 'plan']) {
      await submit(privateTask, via)
      await expect(notice).toContainText('本机')
      await expect(consent).not.toBeVisible()
      await expect(ask).not.toBeVisible()
      await expect(field).toHaveValue(privateTask)
    }
    for (const shortcut of ['另选一组', '分析当前走势']) {
      await button(chat, shortcut).click()
      await expect(notice).toContainText('未发送给 AI')
      await expect(ask).not.toBeVisible()
      await expect(field).toHaveValue(privateTask)
    }
    for (const prior of [texts[3] + '红球还要沿用上次的方案。', texts[3] + '红球和第1组一样。', texts[4] + '蓝球参考第二组方案。']) {
      for (const via of ['click', 'plan']) {
        await submit(prior, via)
        await expect(notice).toContainText(/引用|方案|新选号/)
        await expect(field).toHaveValue(prior)
        await expect(consent).not.toBeVisible()
        await expect(review).not.toBeVisible()
      }
    }
    for (const text of [texts[3], texts[4]]) {
      await submit(text, 'plan')
      await expect(consent.locator('.provider-question')).toHaveText(text)
      await cancel(consent, text)
    }
    const mode = chat.getByLabel('回答模式')
    await mode.selectOption('quick')
    await submit(texts[3], 'enter')
    await expect(consent).toContainText('快速')
    await expect(consent.getByTestId('plan-repair')).toHaveCount(0)
    await cancel(consent, texts[3])
    await mode.selectOption('smart')
    await revoked()
    expect(posts).toEqual([])
    await stop()
    expect(posts).toEqual(['plan', 'stop'])

    function parity(tickets) {
      for (const pick of tickets) expect(pick.reds.filter(n => n % 2)).toHaveLength(3)
    }
    const preview = chat.locator('.agent-preview')
    for (const [i, text] of texts.slice(0, 3).entries()) {
      await field.fill(text)
      await expect(preview).toContainText('条件选号 · 2 注 · 本机免费')
      await expect(send).toBeEnabled()
      if (i === 1) await field.press('Enter')
      else await send.dblclick()
      await expect(review).toContainText('必须每注 · 红球 3 奇 3 偶')
      await expect(review.getByTestId('solve-preview').locator('li')).toHaveCount(1)
      stages.entry++
      parity(await generate(2))
      stages.tickets += 2
      stages.delivered++
    }
    for (const [i, text] of [grouped, texts[3], texts[4]].entries()) {
      await field.fill(text)
      await expect(preview).toContainText('AI 理解条件')
      await expect(send).toBeEnabled()
      if (i === 1) await field.press('Enter')
      else await send.click()
      const reply = await approve(text)
      expect(reply.status).toBe('ready')
      await expect(review.getByTestId('plan-workflow')).toContainText('本机执行计划')
      await expect(review.locator('.provider-question')).toHaveText(text)
      await expect(review.getByRole('checkbox')).toHaveCount(0)
      const evidence = review.getByTestId('plan-evidence')
      if (i === 0) {
        await expect(review).toContainText('取样 18 期')
        await expect(evidence).toContainText('必须整组 · 蓝球各不相同')
        await expect(evidence).toContainText('必须每注 · 红球 3 奇 3 偶')
        const tickets = await generate(2)
        parity(tickets)
        expect(tickets[0].blue).not.toBe(tickets[1].blue)
      } else if (i === 1) {
        const byTicket = review.getByTestId('plan-by-ticket')
        await byTicket.locator('summary').click()
        await expect(byTicket.locator('dd')).toHaveText(['04', '13', '04'].map(blue =>
          '必须蓝球取 ' + blue + '，必须保留红球 29'))
        const tickets = await generate(3)
        expect(tickets.map(t => t.blue)).toEqual([4, 13, 4])
        for (const ticket of tickets) expect(ticket.reds).toContain(29)
      } else {
        await expect(evidence.locator('li')).toHaveCount(3)
        for (const fact of ['保留红球 05', '保留红球 24', '排除蓝球 05']) {
          await expect(evidence).toContainText('必须每注 · ' + fact)
        }
        const [ticket] = await generate(1)
        expect(ticket.reds).toEqual(expect.arrayContaining([5, 24]))
        expect(ticket.blue).not.toBe(5)
      }
      stages.delivered++
      stages.tickets += reply.spec.count
    }
    expect(stages).toEqual({ entry: 10, planConsent: 3, preview: 7, delivered: 6, tickets: 12 })
    expect(posts).toEqual(['plan', 'stop', 'suggest', 'suggest', 'suggest',
      'plan', 'suggest', 'plan', 'suggest', 'plan', 'suggest'])
    await rollover()
  }
  try {
    const [reply, landing] = await Promise.all([
      page.waitForResponse(r => r.url().startsWith(origin + '/api/v1/draws?')),
      page.goto(origin),
    ])
    expect(await landing.headerValue('X-Shicai-Offline')).toBe(marker)
    const draws = (await reply.json()).draws.filter(d => d.result_state === 'verified')
    expect(draws).toHaveLength(100)
    await expect(page.locator('.assistant-summary')).toContainText('今日余 ¥')
    await button(page, '选号助手').click()
    if (legacy) {
      await legacyCases(draws)
      expect(stages.entry).toBe(18)
      expect(posts).toEqual([])
    } else await newCases(draws)
    expect(errors).toEqual([])
    console.log(engine, mobile ? '360x800' : '1440x900', legacy ? 'legacy' : 'AI25', {
      ...(legacy ? { entry: stages.entry, posts: posts.length } : stages), elapsed_ms: Math.round(performance.now() - started),
    })
  } finally {
    await context.close()
  }
}

try {
  await exercise(false)
  await exercise(true)
} finally {
  await browser.close()
}
