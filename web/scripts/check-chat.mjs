// A08/A11 with a real loopback trial, browser IndexedDB and a private clock pipe.
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { chromium, expect, webkit } from '@playwright/test'
import { questionPair, guestFollowUps } from './check-conversations.mjs'
import { checkLocalTrends, checkPendingDraw } from './check-trend-queries.mjs'
import { checkGuestStrategies } from './check-strategies.mjs'

const [engine, origin, mode] = process.argv.slice(2)
if (!['chrome', 'webkit'].includes(engine) || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) {
  throw new Error('Run through tests.check_assistant --chat')
}
const pipe = createInterface({ input: process.stdin })
const replies = pipe[Symbol.asyncIterator]()
const directory = 'test-results/chat-' + engine + '/'
await mkdir(directory, { recursive: true })
const system = existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
const browser = engine === 'webkit' ? await webkit.launch() :
  await chromium.launch({ channel: system ? 'chrome' : undefined })
const button = (root, name) => root.getByRole('button', { name, exact: true })
const row = page => page.getByTestId('pick-row')
const candidates = page => page.getByTestId('candidate-row')
const chosen = root => root.locator('[data-ball][aria-pressed=true] .digit')
const saved = page => page.getByTestId('saved-ticket')
const trial = page => page.getByRole('region', { name: '助手试用' })
const chat = page => page.getByRole('dialog', { name: '拾彩选号助手' })
const cards = page => chat(page).locator('.chat-reply:has(.numbers)')
const add = page => button(page, '加入号码单')
const endpoint = origin + '/api/v1/assistant/suggest'
const errors = []
const deadline = setTimeout(() => {
  console.error('Timed out waiting for the chat walkthrough')
  process.exit(1)
}, 150_000)

async function open(page) {
  await button(page, '选号助手').click()
  await expect(chat(page)).toBeVisible()
  expect(await chat(page).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
}

async function advance(page, phase) {
  process.stdout.write(phase + '\n')
  expect((await replies.next()).value).toBe('ok')
  await button(page, '核实期次').click()
}

async function delayed(page) {
  let received, release, finished
  const started = new Promise(resolve => { received = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const done = new Promise(resolve => { finished = resolve })
  await page.route(endpoint, async route => {
    const response = await route.fetch()
    received(response.status())
    await gate
    // Changing issue aborts the browser request before it can consume the body.
    await route.fulfill({ response }).catch(() => {})
    finished()
  }, { times: 1 })
  await button(page, '模拟补齐').click()
  expect(await started).toBe(200)
  return async () => { release(); await done }
}

async function checkLineEndpoints(page) {
  const lines = page.getByTestId('forecast-line')
  await expect(lines).toHaveCount(7)
  const distance = await lines.evaluateAll(segments => {
    const balls = [...document.querySelectorAll('.picker[data-active=true] [data-ball][aria-pressed=true]')]
    return segments.map((line, i) => {
      const rect = balls[i].getBoundingClientRect()
      const end = new DOMPoint(line.x2.baseVal.value, line.y2.baseVal.value).matrixTransform(line.getScreenCTM())
      return Math.hypot(end.x - rect.left - rect.width / 2, end.y - rect.top - rect.height / 2)
    })
  })
  expect(Math.max(...distance)).toBeLessThan(1.5)
}

async function exercise(mobile) {
  const page = await browser.newPage({
    viewport: mobile ? { width: 360, height: 800 } : { width: 1366, height: 900 },
    hasTouch: mobile, isMobile: mobile,
  })
  page.setDefaultTimeout(10000)
  const tag = mobile ? 'phone' : 'desktop'
  const shot = label => page.screenshot({ path: directory + tag + '-' + label + '.png' })
  page.on('pageerror', error => errors.push(error.message))
  const requests = []
  page.on('request', request => {
    if (request.url().startsWith('http') && new URL(request.url()).origin !== origin) errors.push('wrong origin')
    if (request.url().includes('/me/preferences')) errors.push('guest attempted to read account preferences')
    if (request.method() !== 'GET') {
      if (request.url() !== endpoint) errors.push('unexpected write')
      else requests.push(request.postDataJSON())
    }
  })
  await page.goto(origin)
  await expect(row(page)).toHaveAttribute('data-code', '2026142')
  await expect(trial(page)).toContainText('今日剩余 20 次')
  await button(page, '近 10 期').click()
  await button(page, '近 20 期').click()
  for (const n of [1, 2, 4]) await row(page).locator('[data-ball=red-' + n + ']').click()
  const manual = ['01', '02', '04']
  await expect(chosen(row(page))).toHaveText(manual)
  await open(page)
  await expect(chat(page)).toContainText('当前 20 期')
  if (mode !== '--provider') await checkGuestStrategies(page, shot, manual)
  if (mode === '--provider' || mode === '--follow-ups') {
    const follows = mode === '--follow-ups'
    if (follows) await guestFollowUps(page, label => shot('follow-' + label))
    else await questionPair(page, 'guest', label => shot('question-' + label))
    expect(requests).toHaveLength(follows ? 4 : 2)
    await button(cards(page).last(), '放到图上').click()
    await expect(chosen(candidates(page))).toHaveText(follows
      ? ['01', '02', '04', '05', '06', '09', '07'] : ['01', '02', '03', '04', '05', '06', '01'])
    await expect(chosen(row(page))).toHaveText(manual)
    await expect(saved(page)).toHaveCount(0)
    await page.close()
    return
  }
  await button(chat(page), '分析当前走势').click()
  await expect(chat(page)).toContainText('20 期已核实开奖')
  expect(requests[0]).toMatchObject({ action: 'analyze', draft: null, from_issue: '2026122', to_issue: '2026141' })
  await chat(page).locator('.chat-stats summary').click()
  await expect(chat(page).locator('.chat-stats b')).toHaveCount(49)
  await button(chat(page), '保留已选并补齐').click()
  await expect(cards(page)).toHaveCount(1)
  const first = await cards(page).first().locator('.ball').allTextContents()
  expect(first).toEqual(expect.arrayContaining(manual))
  expect(requests[1].draft.pick.reds).toEqual([1, 2, 4])
  await button(cards(page).first(), '再生成').click()
  await expect(cards(page)).toHaveCount(2)
  const second = await cards(page).last().locator('.ball').allTextContents()
  expect(second).not.toEqual(first)
  await expect(candidates(page)).toHaveCount(0)
  await expect(saved(page)).toHaveCount(0)
  await shot('chat')
  await checkLocalTrends(page, shot)
  await button(cards(page).last(), '放到图上').click()
  await expect(chat(page)).toHaveCount(0)
  await expect(chosen(candidates(page))).toHaveText(second)
  await expect(chosen(row(page))).toHaveText(manual)
  await checkLineEndpoints(page)
  await open(page)
  await button(cards(page).first(), '放到图上').click()
  await expect(candidates(page)).toHaveCount(2)
  await checkLineEndpoints(page)
  await button(page, '聚焦主选号行').click()
  await expect(page.getByTestId('forecast-line')).toHaveCount(0)
  await button(page, '聚焦 AI 选号 2').click()
  await checkLineEndpoints(page)
  await candidates(page).last().locator('[data-ball=red-1]').click()
  await expect(page.getByTestId('forecast-line')).toHaveCount(1)
  await button(page, '撤销选号').click()
  await expect(chosen(candidates(page).last())).toHaveText(first)
  await shot('rows')
  await add(page).click()
  await expect(saved(page)).toHaveCount(1)
  await expect(saved(page)).toContainText('AI 辅助')
  await expect(saved(page).locator('.ball')).toHaveText(first)
  await expect(chosen(candidates(page))).toHaveText(second)
  await expect(chosen(row(page))).toHaveText(manual)
  // Reuse the saved card. A duplicate is rejected without consuming either draft.
  await open(page)
  await button(cards(page).first(), '放到图上').click()
  await add(page).click()
  await expect(page.getByTestId('duplicate-hint')).toBeVisible()
  await expect(candidates(page)).toHaveCount(2)
  await expect(saved(page)).toHaveCount(1)
  await button(page, '移除候选').click()
  await expect(chosen(row(page))).toHaveText(manual)
  await button(page, '聚焦 AI 选号 1').click()
  const blue = Number(second[6]) % 16 + 1
  await candidates(page).locator('[data-ball=blue-' + blue + ']').click()
  await add(page).click()
  await expect(saved(page)).toHaveCount(2)
  await expect(saved(page).last()).toContainText('混合')
  await expect(chosen(row(page))).toHaveText(manual)
  await open(page)
  await button(chat(page), '比较已存方案').click()
  await expect(chat(page)).toContainText('本期已存 2 注')
  expect(requests).toHaveLength(3)
  await button(chat(page), '关闭助手').click()
  await page.reload()
  await expect(chosen(row(page))).toHaveText(manual)
  await expect(saved(page)).toHaveCount(2)
  await expect(candidates(page)).toHaveCount(0)
  await button(page, '清空选号').click()
  await open(page)
  const input = chat(page).getByRole('textbox')
  await input.fill('生日 1998-08-16')
  await button(chat(page), '发送指令').click()
  await expect(input).toHaveValue('保留红球 08、16')
  expect(requests).toHaveLength(3)
  await button(chat(page), '发送指令').click()
  await expect(cards(page)).toHaveCount(1)
  expect(requests[3].draft.pick.reds).toEqual([8, 16])
  expect(JSON.stringify(requests)).not.toContain('1998')
  await button(cards(page), '放到图上').click()
  await expect(candidates(page)).toHaveCount(0)
  await expect(chosen(row(page))).toHaveCount(7)
  await expect(row(page)).toContainText('AI')
  await expect(saved(page)).toHaveCount(2)
  await button(page, '撤销选号').click()
  await expect(chosen(row(page))).toHaveCount(0)
  // A17: a guest can use the number once, without creating any account rule.
  await open(page)
  await input.fill('以后都带上 08')
  await button(chat(page), '发送指令').click()
  await expect(cards(page)).toHaveCount(2)
  await expect(cards(page).last()).toContainText('登录并开启偏好记忆')
  expect(requests[4].draft.pick.reds).toEqual([8])
  expect(requests[4]).not.toHaveProperty('memory_version')
  expect(requests[4].message).toBe('')
  await button(chat(page), '关闭助手').click()
  const resume = await delayed(page)
  await row(page).locator('[data-ball=red-2]').click()
  await resume()
  await expect(trial(page)).toContainText('本次结果未展示')
  await expect(chosen(row(page))).toHaveText(['02'])
  await expect(page.getByTestId('book-status')).toContainText('已保存')
  const oldRange = await delayed(page)
  await button(page, '近 10 期').click()
  await button(page, '近 30 期').click()
  await oldRange()
  await expect(trial(page)).toContainText('本次结果未展示')
  await expect(trial(page).locator('.assistant-result .ball')).toHaveCount(7)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  if (mobile) await rollover(page)
  await page.close()
}

async function rollover(page) {
  // Keep a real unconfirmed candidate on the plot as well as the manual draft.
  await button(trial(page), '放到图上').click()
  await expect(candidates(page)).toHaveCount(1)
  await button(page, '聚焦主选号行').click()
  const resume = await delayed(page)
  await advance(page, 'waiting')
  await expect(row(page)).toHaveAttribute('data-code', '2026143')
  await resume()
  await expect(page.locator('.draw-status')).toContainText('等待官方结果')
  await expect(trial(page)).toContainText('已清除旧对话')
  await expect(chosen(row(page))).toHaveCount(0)
  await expect(candidates(page)).toHaveCount(0)
  await expect(saved(page)).toHaveCount(0)
  await expect(trial(page).locator('.assistant-result')).toHaveCount(0)
  await button(page, '随机一注').click()
  await expect(chosen(row(page))).toHaveCount(7)
  const newDraft = await chosen(row(page)).allTextContents()
  await expect(page.getByTestId('forecast-line')).toHaveCount(0)
  await open(page)
  await checkPendingDraw(page, newDraft)
  await button(chat(page), '关闭助手').click()
  await page.getByTestId('past-open').click()
  await expect(page.getByTestId('past-ticket')).toHaveCount(2)
  await expect(page.getByTestId('past-draft').locator('.ball')).toHaveText('02')
  await expect(page.getByTestId('past-sheet')).toContainText('只读')
  await button(page, '关闭').click()
  await advance(page, 'published')
  await expect(page.locator('.past-strip')).toContainText('已核对 2 注')
  await expect(chosen(row(page))).toHaveText(newDraft)
  await expect(saved(page)).toHaveCount(0)
  await expect(candidates(page)).toHaveCount(0)
  await page.getByTestId('past-open').click()
  await expect(page.getByTestId('past-result')).toBeVisible()
  await expect(page.getByTestId('past-draft').locator('.ball')).toHaveText('02')
}

try {
  await exercise(false)
  await exercise(true)
  expect(errors).toEqual([])
} finally {
  clearTimeout(deadline)
  pipe.close()
  await browser.close()
}
