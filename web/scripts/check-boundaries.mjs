// A18 and A13 against one real session, the disposable account database and the sample feed.
import { readFile } from 'node:fs/promises'
import { expect } from '@playwright/test'
import { synced } from './check-sync.mjs'

const button = (p, name) => p.getByRole('button', { name, exact: true })
const row = p => p.getByTestId('pick-row')
const draft = p => row(p).locator('[aria-pressed=true] .digit')
const tickets = p => p.getByTestId('saved-ticket')
const marks = p => p.getByTestId('mark-circle')
const numbers = [1, 4, 7, 10, 13, 16]
const digits = n => String(n).padStart(2, '0')
const balls = blue => [...numbers, blue].map(digits)
const issuePath = '/api/v1/me/issues/2026142'
const replayPath = '/api/v1/replay/2026142/'

async function select(p, blue) {
  for (const n of numbers) await row(p).locator('[data-ball=red-' + n + ']').click()
  await row(p).locator('[data-ball=blue-' + blue + ']').click()
  await expect(draft(p)).toHaveText(balls(blue))
}

async function mark(p, n) {
  await button(p, '标记工具').click()
  await p.locator('[data-code="2026141"] [data-ball=red-' + n + ']').click()
  await expect(marks(p)).toHaveCount(1)
  await synced(p)
  await button(p, '完成标记').click()
}

// A rejected UI mutation triggers a refresh. Send two valid writes directly from the
// still-open page with its last accepted version, then use the real remove button.
async function staleWrites(p, sheet) {
  await expect(row(p)).toHaveAttribute('data-code', '2026142')
  const failures = await p.evaluate(async ({ path, sheet, reds }) => {
    const { csrf } = await (await fetch('/api/v1/session')).json()
    const results = []
    for (const method of ['POST', 'PUT']) {
      const response = await fetch(path + '/picks' + (method === 'PUT' ? '/' + sheet.picks[0].id : ''), {
        method, headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify({ request_id: crypto.randomUUID(), base_version: sheet.version,
          reds, blue: 8, origin: 'manual' }),
      })
      results.push([method, response.status, (await response.json()).error?.code])
    }
    return results
  }, { path: issuePath, sheet, reds: numbers })
  expect(failures).toEqual([['POST', 409, 'ISSUE_CLOSED'], ['PUT', 409, 'ISSUE_CLOSED']])
  const refused = p.waitForResponse(r => r.request().method() === 'DELETE' &&
    new URL(r.url()).pathname === issuePath + '/picks/' + sheet.picks[0].id)
  await button(p, '移除第1注').click()
  const response = await refused
  expect(response.status()).toBe(409)
  expect((await response.json()).error.code).toBe('ISSUE_CLOSED')
}

// Check the labels painted into the PNG as well as the downloaded file and its dimensions.
export async function image(p, trigger, filename, height, afterPreview) {
  const painted = await p.evaluateHandle(() => {
    const labels = []
    const draw = CanvasRenderingContext2D.prototype.fillText
    CanvasRenderingContext2D.prototype.fillText = function (...args) {
      if (this.canvas.width === 1080) labels.push(args[0])
      return draw.apply(this, args)
    }
    return () => { CanvasRenderingContext2D.prototype.fillText = draw; return labels }
  })
  await trigger.click()
  await expect(p.getByTestId('export-preview')).toHaveJSProperty('naturalWidth', 1080)
  const labels = await painted.evaluate(restore => restore())
  await painted.dispose()
  if (afterPreview) await afterPreview()
  const [file] = await Promise.all([p.waitForEvent('download'), button(p, '下载图片').click()])
  expect(file.suggestedFilename()).toBe(filename)
  const bytes = await readFile(await file.path())
  expect(bytes.subarray(1, 4).toString()).toBe('PNG')
  expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([1080, height])
  expect(labels).toContain('第 2026142 期')
  expect(labels.join(' ')).not.toMatch(/@|alice|2026143/)
  return labels
}

async function archive(p, sheet, shot) {
  await p.getByTestId('account-history').click()
  const previous = p.getByTestId('account-history-issue')
  await expect(previous).toHaveAttribute('data-code', '2026142')
  const original = p.waitForResponse(r => new URL(r.url()).pathname === issuePath)
  await previous.click()
  expect(await (await original).json()).toMatchObject({ ...sheet, closed: true })
  const saved = p.getByTestId('account-history-sheet')
  await expect(saved).toContainText('等待开奖')
  await expect(saved).toContainText('已确认 5 注 · 只读')
  await expect(saved.getByRole('button', { name: /移除|编辑/ })).toHaveCount(0)
  const choices = [1, 2, 3, 4, 5]
  await expect(saved.getByTestId('account-history-ticket').locator('.ball')).toHaveText(choices.flatMap(balls))
  await shot(p, 'history')
  const labels = await image(p, button(saved, '保存图片'), '拾彩-双色球-2026142.png', 1158)
  expect(labels).toContain('共 5 注')
  expect(labels.filter(label => /^\d\d$/.test(label))).toEqual(choices.flatMap(n => [digits(n), ...balls(n)]))
  await button(p, '返回号码单').click()
  await button(p, '关闭').click()
}

export async function replay(p, shot) {
  await button(p, '历史回放').click()
  await p.getByLabel('目标期').selectOption('2026142')
  const calls = []
  const capture = request => {
    if (new URL(request.url()).pathname.startsWith('/api/')) calls.push(request)
  }
  p.on('request', capture)
  const windowData = p.waitForResponse(r => new URL(r.url()).pathname === replayPath + 'history')
  await button(p, '开始回放').click()
  const { draws, target, generation } = await (await windowData).json()
  expect(Object.keys(target).sort()).toEqual(['code', 'draw_date', 'gap_before', 'previous_code'])
  expect(target).toMatchObject({ code: '2026142', previous_code: '2026141' })
  expect(draws.at(-1).code).toBe('2026141')
  await expect(row(p)).toHaveAttribute('data-code', '2026142')
  await expect(p.getByRole('heading', { name: '历史回放' })).toBeVisible()
  await expect(p.getByTestId('draw-row').last()).toHaveAttribute('data-code', '2026141')
  await expect(draft(p)).toHaveCount(0)
  await expect(marks(p)).toHaveCount(0)
  await expect(p.locator('body')).not.toContainText(/2026143|@|alice/)
  await expect(p.getByRole('button', { name: /开奖历史|账号|登录|号码单|常用号码|分析记录|助手|会话|偏好/ })).toHaveCount(0)
  await expect(p.locator('.assistant-trial, .chat-reply')).toHaveCount(0)
  await expect(p.getByTestId('candidate-row')).toHaveCount(0)
  await p.evaluate(() => window.dispatchEvent(new Event('online')))
  await button(p, '号码分布').click()
  await p.locator('.range-button').click()
  await button(p, '自定义范围').click()
  const options = p.getByLabel('结束期').locator('option')
  await expect(options).toHaveText(draws.map(draw => draw.code))
  expect(await options.allTextContents()).not.toContain('2026142')
  await p.getByLabel('起始期').selectOption({ label: '2026141' })
  await button(p, '应用范围').click()
  await expect(p.getByTestId('draw-row')).toHaveCount(1)
  await expect(p.locator('[data-frequency=blue-1]')).toHaveText('开出1次')
  await expect(p.locator('[data-frequency=blue-8]')).toHaveText('开出0次')
  await select(p, 8)
  await expect(p.getByTestId('replay-save')).toContainText('回放已保存到本机')
  await shot(p, 'replay')
  const save = button(p, '保存回放图片')
  const before = await image(p, save, '拾彩-历史回放-2026142-试选-演示.png', 641)
  expect(before).toEqual(expect.arrayContaining(['历史回放', '我的试选']))
  expect(before.filter(label => /^\d\d$/.test(label))).toEqual(balls(8))
  expect(before.join(' ')).not.toMatch(/开奖号码|命中|助手|会话|偏好|AI/)
  await button(p, '关闭').click()
  const result = p.getByTestId('replay-result')
  await expect(result).toHaveCount(0)
  expect(calls.map(r => r.method() + ' ' + new URL(r.url()).pathname)).toEqual(['GET ' + replayPath + 'history'])
  await button(p, '揭晓结果').click()
  const answer = ['01', '03', '05', '15', '21', '22', '08']
  await expect(result.locator('.numbers').first().locator('.ball')).toHaveText(answer)
  await expect(result.locator('.check-entry .ball')).toHaveText(balls(8))
  await expect(p.getByTestId('replay-save')).toContainText('回放已保存到本机')
  const after = await image(p, save, '拾彩-历史回放-2026142-已揭晓-演示.png', 871)
  expect(after).toEqual(expect.arrayContaining(['历史回放', '我的试选', '开奖号码', '命中 1 红 1 蓝']))
  expect(after.filter(label => /^\d\d$/.test(label))).toEqual([...answer, ...balls(8)])
  await button(p, '关闭').click()
  await p.reload()
  await expect(p.getByText('上次已揭晓')).toBeVisible()
  await expect(p.locator('.assistant-trial, .chat-reply')).toHaveCount(0)
  await expect(result).toHaveCount(0)
  await expect(draft(p)).toHaveText(balls(8))
  await expect(marks(p)).toHaveCount(0)
  p.off('request', capture)
  expect(calls.map(r => r.method() + ' ' + r.url().split(replayPath).at(-1))).toEqual([
    'GET history', 'POST reveal?generation=' + generation, 'GET history',
  ])
  for (const request of calls) {
    const headers = await request.allHeaders()
    // Keep potential credentials out of failure messages.
    const path = new URL(request.url()).pathname
    expect('cookie' in headers, path + ' sent cookies').toBe(false)
    expect('x-csrf-token' in headers, path + ' sent an account token').toBe(false)
    expect(!!request.postData(), path + ' sent a request body').toBe(false)
  }
  await button(p, '退出回放').click()
}

export async function checkBoundaries({ device, login, logout, ready, fixture, shot }) {
  const p = await device(1366)
  await login(p, 'alice', true)
  let sheet
  for (let n = 1; n <= 5; n++) {
    await ready(p)
    await select(p, n)
    await synced(p)
    const added = p.waitForResponse(r => new URL(r.url()).pathname === issuePath + '/picks')
    await button(p, '加入账号号码单').click()
    sheet = (await (await added).json()).sheet
    await expect(tickets(p)).toHaveCount(n)
    await expect(draft(p)).toHaveCount(0)
  }
  await mark(p, 5)
  await shot(p, 'before-cutoff')
  await fixture('cutoff')
  await staleWrites(p, sheet)
  await expect(row(p)).toHaveAttribute('data-code', '2026143')
  await ready(p)
  await expect(tickets(p)).toHaveCount(0)
  await expect(marks(p)).toHaveCount(0)
  await p.setViewportSize({ width: 390, height: 844 })
  await archive(p, sheet, shot)
  await select(p, 6)
  await synced(p)
  await button(p, '加入账号号码单').click()
  await expect(tickets(p).locator('.ball')).toHaveText(balls(6))
  await expect(p.locator('.draw-status')).toContainText('2026142 期已截止，等待官方结果')
  await fixture('reveal')
  await button(p, '核实期次').click()
  await expect(p.locator('.draw-status')).not.toContainText('等待官方结果')
  await ready(p)
  await row(p).locator('[data-ball=red-9]').click()
  await expect(draft(p)).toHaveText(['09'])
  await synced(p)
  await mark(p, 11)
  const currentMark = await marks(p).getAttribute('style')
  await replay(p, shot)
  await ready(p)
  await expect(row(p)).toHaveAttribute('data-code', '2026143')
  await expect(tickets(p).locator('.ball')).toHaveText(balls(6))
  await expect(draft(p)).toHaveText(['09'])
  await expect(marks(p)).toHaveAttribute('style', currentMark)
  await synced(p)
  await shot(p, 'restored')
  await logout(p)
}
