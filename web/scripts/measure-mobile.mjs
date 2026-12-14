import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium, webkit } from 'playwright'

// Default to the standalone build. With --api, load the local chart before sampling.
// Timings include browser scheduling. They are diagnostic, not device speed limits.
const useWebKit = process.argv.includes('--webkit') || process.env.SHICAI_BROWSER_CHANNEL === 'webkit'
const api = process.argv.includes('--api')
const endpoint = new URL('http://127.0.0.1:5173/?source=api')
const file = process.argv.slice(2).find(arg => !arg.startsWith('--')) || 'dist/shicai.html'
const channel = process.env.SHICAI_BROWSER_CHANNEL ||
  (existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe') ? 'chrome' : undefined)
const browser = useWebKit ? await webkit.launch() : await chromium.launch({ channel })
try {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1,
    serviceWorkers: 'block',
  })
  page.setDefaultTimeout(15000)
  if (api) {
    await page.context().route(url => url.origin !== endpoint.origin, route => route.abort())
    await page.context().routeWebSocket(url => url.origin !== 'ws://' + endpoint.host, ws => ws.close())
    await page.goto(endpoint.href)
  } else {
    await page.context().setOffline(true)
    await page.goto(pathToFileURL(resolve(file)).href)
  }
  await page.locator('.mark-button:enabled').waitFor()
  await page.locator('.picker [data-ball="red-5"]:enabled').waitFor()
  const source = api ? await page.evaluate(() => document.documentElement.dataset.drawSource) : 'offline'
  if (api && !['sample', 'snapshot'].includes(source)) throw new Error('未加载联调数据，停止测量')
  const rows = await page.evaluate(async () => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
    async function afterClick(button) {
      if (!button?.isConnected || button.disabled) throw new Error('测量按钮不可用')
      await frame()
      const start = performance.now()
      button.click()
      await frame()
      await frame()
      return performance.now() - start
    }
    const percentile = (samples, pct) => Math.round([...samples].sort((a,b) => a-b)[Math.ceil(samples.length * pct) - 1])
    const grid = document.querySelector('.grid-scroll')
    const rows = []
    for (const count of [10, 30, 100]) {
      if (grid.querySelectorAll('.history-row').length !== count) {
        await afterClick(document.querySelector('.range-button'))
        const option = Array.from(document.querySelectorAll('.range-panel button'))
          .find(b => b.textContent.replace(/\s/g, '') === '近' + count + '期')
        if (!option) throw new Error('无法选择近 ' + count + ' 期，请准备至少 100 期历史数据')
        await afterClick(option)
      }
      const visible = grid.querySelectorAll('.history-row')
      const first = visible[0]?.dataset.code
      const lastCode = visible[visible.length - 1]?.dataset.code
      if (visible.length !== count || !first || !lastCode || (rows.length && rows[0].last !== lastCode)) {
        throw new Error('未能切换到近 ' + count + ' 期，或末期期号发生变化')
      }
      const intervals = []
      let last = await frame()
      for (let i = 1; i <= 60; i++) {
        const progress = 1 - Math.abs(i / 30 - 1)
        grid.scrollLeft = (grid.scrollWidth - grid.clientWidth) * progress
        grid.scrollTop = (grid.scrollHeight - grid.clientHeight) * (1 - progress)
        const now = await frame()
        intervals.push(now - last)
        last = now
      }
      const pick = grid.querySelector('.picker [data-ball="red-5"]')
      const picks = []
      for (let i = 0; i < 8; i++) {
        picks.push(await afterClick(pick))
        if (pick.getAttribute('aria-pressed') !== String(i % 2 === 0)) throw new Error('红 05 未切换选中状态')
      }
      const marks = []
      for (let i = 0; i < 4; i++) {
        marks.push(await afterClick(document.querySelector('.mark-button')))
        await afterClick(document.querySelector('.finish-marks'))
        if (document.querySelector('.finish-marks')) throw new Error('未退出标记模式')
      }
      rows.push({ count, first, last: lastCode, scrollP95: percentile(intervals, .95), pickMedian: percentile(picks, .5),
        openMarksMedian: percentile(marks, .5) })
    }
    return rows
  })
  const { first, last, count } = rows.at(-1)
  const target = api ? { mode: 'api', url: endpoint.href } : { mode: 'offline', file }
  console.log(JSON.stringify({ engine: browser.browserType().name(), version: browser.version(),
    ...target, source, sample: { first, last, count }, ms: rows }))
} finally {
  await browser.close()
}
