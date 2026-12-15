// Run after building migration pages without --install. Every HTTP response,
// including the document itself, is supplied by an isolated browser fixture.
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { chromium, expect, webkit } from '@playwright/test'

const engine = process.argv[2]
if (!['chrome', 'webkit'].includes(engine)) throw new Error('请指定 chrome 或 webkit')
const system = existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
const browser = engine === 'webkit' ? await webkit.launch() : await chromium.launch({ channel: system ? 'chrome' : undefined })
const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const issue = '2026142'
const entry = { id: id(1), reds: [1, 2, 3, 4, 5, 6], blue: 7, origin: 'manual' }
const csrf = 'c'.repeat(64)
const email = 'a***@example.invalid'
const draft = {
  origin: 'manual', pick: { reds: [8], blue: null }, locked: { reds: [8], blue: null },
  excluded: { reds: [], blues: [1] },
}
const changes = [
  { entity: 'sheet', key: issue, value: null },
  { entity: 'sheet', key: '2026141', value: null, removed: true },
  { entity: 'draft', key: issue, value: draft },
  { entity: 'draft', key: issue + ':' + id(2), value: draft },
  { entity: 'favorite', key: id(3), value: { reds: entry.reds, blue: 3, name: '一组' } },
  { entity: 'analysis', key: issue, value: {
    updatedAt: 42, startCode: '2026140', endCode: '2026141', connected: false,
    marks: [{ id: id(4), kind: 'circle', a: { code: issue, color: 'red', n: 3 } }],
  } },
].map(row => ({ version: 1, removed: false, ...row }))

async function check(mode) {
  const personal = mode === 'personal'
  const origin = 'http://127.0.0.1:48721'
  const html = await readFile(new URL('../test-results/record-export/' + mode + '/migrate.html', import.meta.url), 'utf8')
  const context = await browser.newContext({ viewport: { width: 360, height: 800 }, serviceWorkers: 'block' })
  const page = await context.newPage()
  page.setDefaultTimeout(6000)
  const requests = [], errors = [], downloads = []
  let changed = false
  page.on('download', download => downloads.push(download))
  page.on('pageerror', error => errors.push(error.message))
  await context.route('**/*', async route => {
    const request = route.request()
    if (request.url() === origin + '/migrate.html') return route.fulfill({ contentType: 'text/html', body: html })
    const url = new URL(request.url())
    requests.push(url.pathname + url.search)
    const session = url.pathname === '/api/v1/session'
    const headers = request.headers()
    if (url.origin !== origin || request.method() !== 'GET' ||
      (session ? headers['x-shicai-personal'] !== (personal ? '1' : undefined) : headers['x-csrf-token'] !== csrf)) {
      errors.push('unexpected request')
      return route.abort()
    }
    const replies = {
      '/api/v1/session': { csrf, email, stage: 'write' },
      '/api/v1/me/changes': { reset: true, cursor: 1, more: false, changes },
      ['/api/v1/me/issues/' + issue]: { code: issue, version: 1, closed: false, draw_date: '2026-12-15', picks: [entry] },
      '/api/v1/me/changes?after=1': { reset: false, cursor: changed ? 2 : 1, more: false, changes: [] },
    }
    const reply = replies[url.pathname + url.search]
    if (!reply) {
      errors.push('unexpected destination')
      return route.abort()
    }
    await route.fulfill({ json: { request_id: id(5), ...reply }, headers: {
      'X-Request-ID': id(5), 'Cache-Control': 'no-store', ...(session && personal && { 'X-Shicai-Personal': '1' }),
    } })
  })
  async function file(button, name) {
    const pending = page.waitForEvent('download')
    await button.click()
    const download = await pending
    expect(download.suggestedFilename()).toBe(name + '记录.json')
    const text = await readFile(await download.path(), 'utf8')
    for (const secret of [csrf, email, id(2), 'updatedAt', '2026141:' ]) expect(text).not.toContain(secret)
    const payload = JSON.parse(text)
    expect(payload).toMatchObject({ format: 'shicai-records', version: 1 })
    return payload.records
  }
  try {
    await page.goto(origin + '/migrate.html')
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    expect(requests).toEqual([])
    const local = page.getByRole('button', { name: '导出本机记录' })
    await local.click()
    await expect(page.getByRole('status')).toContainText('没有可导出的记录')
    await page.evaluate(({ entry, issue, sourceId }) => new Promise((resolve, reject) => {
      const open = indexedDB.open('shicai-api-sample', 2)
      open.onerror = () => reject(open.error)
      open.onupgradeneeded = () => {
        if (open.transaction.db.objectStoreNames.length) return reject(new Error('export created a database'))
        const store = name => open.result.createObjectStore(name, { autoIncrement: true })
        const stamp = { schemaVersion: 1, version: 1, updatedAt: 1 }
        store('meta').add({ ...stamp, key: 'visitor', sourceId, count: 0 }, 'visitor')
        store('sheets').add({ ...stamp, code: issue, picksVersion: 1, count: 1, draftId: null })
        store('picks').add({ ...stamp, code: issue, position: 0, data: entry })
        for (const name of ['analyses', 'marks', 'favorites', 'drafts']) store(name)
      }
      open.onsuccess = () => { open.result.close(); resolve() }
    }), { entry, issue, sourceId: id(6) })
    const picks = [{ issue, ...entry }]
    expect(await file(local, '本机')).toEqual({ sourceId: id(6), picks, drafts: [], analyses: [], favorites: [] })
    expect(requests).toEqual([])
    if (mode === 'assistant') {
      await expect(page.getByRole('button')).toHaveCount(1)
    } else {
      const label = personal ? '个人' : '账号'
      const profile = page.getByRole('button', { name: '导出' + label + '记录' })
      const records = await file(profile, label)
      expect(records.picks).toEqual(picks)
      expect(records.drafts).toHaveLength(1)
      expect(records.drafts[0].value).toEqual(draft)
      expect(records.favorites).toHaveLength(1)
      expect(records.analyses[0].value.marks).toHaveLength(1)
      expect(await file(profile, label)).toEqual(records)
      changed = true
      await profile.click()
      await expect(page.getByRole('status')).toContainText('记录有变化')
      expect(downloads).toHaveLength(3)
    }
    expect(errors).toEqual([])
    console.log(engine + ' OK: ' + mode + ' migration export')
  } finally {
    await context.close()
  }
}

try {
  for (const mode of ['assistant', 'conversation', 'personal']) await check(mode)
} finally {
  await browser.close()
}
