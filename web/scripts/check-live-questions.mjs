// Only the L05 launcher can mark a detached PostgreSQL + mock HTTP workspace.
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { chromium, expect, webkit } from '@playwright/test'

const [engine, origin, ...extra] = process.argv.slice(2)
const marker = process.env.SHICAI_L05_FIXTURE
if (extra.length || !['chrome', 'webkit'].includes(engine) || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) ||
    !/^[a-f0-9]{32}$/.test(marker)) throw new Error('Run tests.check_live_questions instead')

const pick = '请根据最近20期中奖球预测最有可能的一注球'
const withRules = '根据最近20期，保留红球01，排除蓝球05，给我一注'
const repeat = '再来一注，同样的要求'
const correction = '我说错了，红球不是01，是18，别的都不变'
const redEdit = '红球 01 换成 18，其余号码不变。'
const rules = '保留红球 01。排除蓝球 05'
const expand = '那换成近30期呢？'
const explain = '再详细解释一下'
const badRatio = '帮我选一注，让红球有3个奇数3个偶数，和值95到105，别有连号。'
const requests = [withRules, expand, explain, pick, correction, repeat, badRatio]
const button = (root, name) => root.getByRole('button', { name, exact: true })
const dialog = (page, name) => page.getByRole('dialog', { name, exact: true })
const system = existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
await mkdir('test-results', { recursive: true })
const browser = engine === 'webkit' ? await webkit.launch() :
  await chromium.launch({ channel: system ? 'chrome' : undefined })

async function check(mobile) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 360, height: 800 } : { width: 1440, height: 900 },
    hasTouch: mobile, isMobile: mobile, serviceWorkers: 'block',
  })
  context.setDefaultTimeout(12000)
  const sent = [], errors = []
  const path = '/api/v1/me/conversations/'
  let fixture = false
  context.on('weberror', () => errors.push('page error'))
  await context.route('**/*', route => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== origin || (req.method() !== 'GET' && !(fixture && url.pathname === path + 'suggest'))) {
      errors.push('unexpected destination or mutation')
      return route.abort()
    }
    if (url.pathname === path + 'suggest') {
      const input = req.postDataJSON()
      if (!fixture || input.suggestion?.message !== requests[sent.length]) {
        errors.push('unexpected or repeated question')
        return route.abort()
      }
      sent.push(input)
    }
    return route.continue()
  })
  const page = await context.newPage()
  const tag = 'test-results/l05-' + engine + '-' + (mobile ? 'mobile' : 'desktop')
  const chat = dialog(page, '拾彩选号助手')
  const consent = dialog(page, '确认本次 DeepSeek 请求')
  const field = chat.getByRole('textbox', { name: '输入选号指令' })
  const cards = chat.locator('.chat-reply:has(.chat-answer)')
  const comparisons = chat.getByTestId('period-comparison')
  const remaining = () => '总余量 ' + (50 - (mobile ? requests.length : 0) - sent.length) + ' 次'
  const noOverflow = async locator => {
    expect(await locator.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  }
  const response = pathname => page.waitForResponse(r => new URL(r.url()).pathname === pathname)
    .then(async r => {
      const data = await r.json()
      expect(r.status(), data.error?.code).toBe(200)
      return data
    })
  async function submit(text) {
    await field.fill(text)
    await button(chat, '发送指令').click()
  }
  async function clarify(text, cancelQuote = false) {
    const before = sent.length
    await field.fill(text)
    await expect(field).toHaveValue(text)
    if (cancelQuote) await button(chat, '取消引用').click()
    await button(chat, '发送指令').click()
    await expect(chat.locator('.chat-notice')).toContainText(cancelQuote ? '已取消引用' : '没有可引用')
    await expect(consent).toHaveCount(0)
    await expect(chat.locator('.chat-quote')).toHaveCount(0)
    await expect(field).toHaveValue(text)
    await expect(chat).toContainText(remaining())
    expect(sent).toHaveLength(before)
    expect(errors).toEqual([])
    await field.fill('')
  }
  async function previewOnly(text, { count, size, rules, previous, edit, structured = false } = {}) {
    const before = sent.length
    await submit(text)
    const kind = count ? '多注选号 · ' + count + ' 注' : previous ? '引用追问' : '自然语言提问'
    await expect(consent.locator('#provider-details > strong')).toContainText(kind)
    if (structured) await expect(consent.locator('.provider-question')).toHaveCount(0)
    else await expect(consent.locator('.provider-question')).toHaveText(text)
    if (size) await expect(consent).toContainText('同时发送 ' + size + ' 期已核实样本')
    if (rules) await expect(consent.locator('.provider-rules').last()).toContainText(rules)
    if (previous) {
      await expect(consent.locator('.provider-reference')).toContainText(previous.explanation)
      await expect(consent.getByRole('checkbox')).toHaveCount(0)
    } else await expect(consent.locator('.provider-reference')).toHaveCount(0)
    if (edit) await expect(consent.locator('.provider-edit')).toHaveText(edit)
    else await expect(consent.locator('.provider-edit')).toHaveCount(0)
    await noOverflow(consent)
    await button(consent, '取消').click()
    await expect(consent).toHaveCount(0)
    await expect(field).toHaveValue(text)
    expect(sent).toHaveLength(before)
    expect(errors).toEqual([])
    await expect(chat).toContainText(remaining())
  }
  async function ask(question, size, { previous, temporary = false, edit } = {}) {
    const before = sent.length
    const cardCount = await cards.count()
    await submit(question)
    await expect(consent.locator('.provider-question')).toHaveText(question)
    await expect(consent).toContainText('和值')
    await expect(consent).toContainText('跨度')
    await noOverflow(consent)
    if (previous) {
      await expect(consent.locator('.provider-reference')).toContainText(previous.explanation)
      await expect(consent.getByRole('checkbox')).toHaveCount(0)
    } else await expect(consent.locator('.provider-reference')).toHaveCount(0)
    expect(sent).toHaveLength(before)
    const [reply] = await Promise.all([response(path + 'suggest'), button(consent, '确认发送').click()])
    expect(sent).toHaveLength(before + 1)
    const input = sent.at(-1)
    expect(input.mode).toBe(temporary ? 'temporary' : 'ordinary')
    expect(input.suggestion).toMatchObject({
      message: question, action: 'ask', provider_consent: 'deepseek', question_consent: true,
      analysis_consent: true,
    })
    if (previous) {
      expect(input.suggestion.reference_consent).toBe(true)
      expect(input.suggestion.reference).toEqual(previous.reference)
      expect(input.suggestion.edit).toEqual(edit)
    } else expect(input.suggestion.reference).toBeUndefined()
    expect(reply.result).toMatchObject({
      source: 'snapshot', action: 'ask', simulated: false, statistics: { sample_size: size },
    })
    if (temporary) expect(reply.conversation).toBeNull()
    await expect(cards).toHaveCount(cardCount + 1)
    const card = cards.last()
    await expect(card.locator('.chat-answer')).toHaveText(reply.result.explanation)
    await expect(card.locator('.numbers .ball')).toHaveCount(!previous || edit || question === repeat ? 7 : 0)
    const stats = card.getByTestId('verified-analysis')
    await expect(stats.locator('summary')).toContainText('本机核算')
    await expect(stats).toContainText(String(size))
    if (!(await stats.evaluate(el => el.open))) await stats.locator('summary').click()
    for (const value of ['和值', '65', '跨度', '32']) await expect(stats).toContainText(value)
    await noOverflow(stats)
    await noOverflow(chat.locator('.chat-log'))
    await expect(chat).toContainText(remaining())
    await expect(chat.locator('.chat-context')).toContainText('当前 10 期')
    return reply
  }
  try {
    const landing = await page.goto(origin)
    expect(await landing.headerValue('X-Shicai-Offline')).toBe(marker)
    fixture = true
    await expect(page.locator('.assistant-summary')).toContainText(remaining())
    await button(page, '选号助手').click()
    await expect(chat.locator('.chat-context')).toContainText('当前 10 期')
    await clarify(repeat)
    await clarify(correction)
    await submit('近101期帮我选一注')
    await expect(chat.locator('.chat-notice')).toContainText(/99|100/)
    await expect(field).toHaveValue('近101期帮我选一注')
    await expect(consent).toHaveCount(0)
    // Replay the confusing requests from the personal trial, without sending them.
    await previewOnly('近20期帮我挑一注，别有连号', { size: 20 })
    await previewOnly('看看20期走势，推荐一注', { size: 20 })
    await previewOnly('根据最近20期，保留红球08和16，排除蓝球05，给我一注', {
      size: 20, rules: '保留红球 08、16。排除蓝球 05',
    })
    await previewOnly('我要两注，不要4和7做蓝球', {
      count: 2, rules: '排除蓝球 04、07', structured: true,
    })
    await previewOnly('给我两注，不要3连号', { count: 2, rules: '当前没有锁定或排除号码' })
    await previewOnly('我想要四注，保留红球10，蓝球避开08，尽可能分散些。', {
      count: 4, rules: '保留红球 10。排除蓝球 08',
    })
    await previewOnly('我想要一注红球三区各取两个、蓝球取偶数，给我看看搭配思路。')
    await previewOnly('今天只买一注，帮我选个冷门一点的，别全是热号。')
    await previewOnly('我想守号，给我来两组，每一组必须有红球08和16，蓝球固定03。', {
      count: 2, rules: '保留红球 08、16，蓝球 03',
    })
    await previewOnly(pick, { size: 20 })

    const first = await ask(withRules, 20)
    expect(first.result.explanation).toContain('本注红球和值 65，跨度 32，奇偶 3:3')
    const facts = cards.first().getByTestId('ticket-facts')
    await facts.locator('summary').click()
    await expect(facts.locator('.ticket-metrics dd')).toHaveText(['65', '32', '3:3', '5:1', '4:1:1'])
    await expect(facts.locator('.ticket-groups dd')).toHaveText(['04、05', '无'])
    const hits = ['20', '20', '20', '20', '20', '20', '2']
    await expect(facts.locator('tbody tr').first().locator('td')).toHaveText(hits)
    await expect(facts.locator('tbody tr').last().locator('td')).toHaveText(Array(7).fill('1'))
    await noOverflow(facts)
    await noOverflow(chat.locator('.chat-log'))
    await facts.scrollIntoViewIfNeeded()
    await page.screenshot({ path: tag + '-facts.png' })
    const firstQuote = { size: 20, rules, previous: first.result }
    await previewOnly(repeat, firstQuote)
    await clarify(repeat, true)
    await previewOnly(correction, { ...firstQuote, edit: redEdit, rules: '保留红球 18。排除蓝球 05' })
    await clarify(correction, true)
    await previewOnly('红球别动，蓝球改成09', { ...firstQuote, edit: '蓝球 02 换成 09，其余号码不变。' })
    const second = await ask(expand, 30, { previous: first.result })
    await previewOnly('那按这个思路帮我配一注吧', { size: 30, previous: second.result })
    const third = await ask(explain, 30, { previous: second.result })
    expect(third.result.from_issue).toBe(second.result.from_issue)
    expect(third.result.to_issue).toBe(second.result.to_issue)
    await cards.last().getByTestId('verified-analysis').scrollIntoViewIfNeeded()
    await page.screenshot({ path: tag + '-answer.png' })

    await submit('近20期连号出现几次？')
    await expect(chat.locator('.trend-local .trend-answer')).toContainText('期出现连号')
    await submit('近20期连号出现几次？不要给我选号。')
    await expect(chat.locator('.trend-local .trend-answer')).toHaveCount(2)
    await expect(chat.locator('.trend-local .trend-answer').last()).toContainText('期出现连号')
    await expect(consent).toHaveCount(0)
    expect(sent).toHaveLength(3)
    await submit('对比近10期和前10期，哪些红球升温了')
    await expect(comparisons).toHaveCount(1)
    await expect(comparisons.first().locator('.period-heading')).toContainText('前 10 期')
    await expect(comparisons.first().locator('.period-focus')).toContainText('红球')
    await submit('那蓝球呢')
    await expect(comparisons).toHaveCount(2)
    await expect(comparisons.last().locator('.period-focus')).toContainText('蓝球')
    await expect(chat).toContainText(remaining())
    await noOverflow(comparisons.last())
    await noOverflow(chat.locator('.chat-log'))
    await page.screenshot({ path: tag + '-comparison.png' })
    expect(sent).toHaveLength(3)

    await button(chat, '临时对话').click()
    await expect(comparisons).toHaveCount(0)
    await expect(cards).toHaveCount(0)
    await clarify(repeat)
    const temporary = await ask(pick, 20, { temporary: true })
    const corrected = await ask(correction, 20, {
      temporary: true, previous: temporary.result, edit: { color: 'red', remove: 1, replace_with: 18 },
    })
    expect(corrected.result.candidate).toEqual({ reds: [4, 5, 10, 12, 18, 33], blue: 2 })
    await expect(cards.last().locator('.numbers .ball')).toHaveText(['04', '05', '10', '12', '18', '33', '02'])
    await button(chat, '结束临时对话').click()
    await expect(cards).toHaveCount(0)
    await expect(chat.locator('.conversation-current')).toContainText('新普通对话')
    await expect(chat).toContainText(remaining())
    await expect(button(chat, '另选一组')).toBeEnabled()
    await clarify(correction)
    await button(chat, '会话历史').click()
    const history = dialog(page, '会话历史')
    await expect(history.getByTestId('conversation-item')).toHaveCount(mobile ? 2 : 1)
    const [archive] = await Promise.all([
      response(path + first.conversation.id), button(history, '继续对话第1项').click(),
    ])
    expect(archive.turns).toHaveLength(3)
    for (const { suggestion } of archive.turns) {
      expect(suggestion.message).toBe('')
      for (const key of ['analysis_consent', 'provider_consent', 'question_consent', 'reference_consent', 'reference']) {
        expect(suggestion[key] == null).toBe(true)
      }
    }
    await expect(comparisons).toHaveCount(0)
    await expect(cards).toHaveCount(3)
    await expect(cards.last().locator('.chat-answer')).toHaveText(third.result.explanation)
    await expect(facts.locator('tbody tr').first().locator('td')).toHaveText(hits)
    await button(cards.first(), '追问').click()
    await previewOnly(repeat, firstQuote)
    const repeated = await ask(repeat, 20, { previous: archive.turns[0].result })
    expect(repeated.result.candidate).toEqual({ reds: [1, 3, 8, 11, 16, 31], blue: 4 })
    await submit('给我一注，取近20期次数最多的6个红球和1个蓝球，同次数取小号。')
    const local = chat.locator('.chat-reply').last()
    await expect(local).toContainText('本机按频次取号 · 不计次数')
    await expect(local.locator('.numbers .ball')).toHaveText(['01', '04', '05', '10', '12', '33', '01'])
    await expect(local.getByTestId('ticket-facts')).toHaveCount(1)
    await expect(button(local, '再生成')).toHaveCount(0)
    await expect(consent).toHaveCount(0)
    await expect(chat).toContainText(remaining())
    expect(sent).toHaveLength(requests.length - 1)

    // The offline provider sends a valid 6+1 whose odd/even split is wrong.
    const before = await chat.locator('.chat-reply').count()
    await submit(badRatio)
    const [failed] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === path + 'suggest'),
      button(consent, '确认发送').click(),
    ])
    expect(failed.status()).toBe(502)
    await expect(chat.locator('.chat-reply')).toHaveCount(before)
    await expect(chat).toContainText(remaining())
    await noOverflow(chat)
    expect(sent).toHaveLength(requests.length)
    expect(errors).toEqual([])
  } finally {
    await context.close()
  }
}

try {
  await check(false)
  await check(true)
  console.log(engine + ' AI03 verified picks and rejection, contextual picks, corrections, analysis, comparisons, archive and temporary mode passed')
} finally {
  await browser.close()
}
