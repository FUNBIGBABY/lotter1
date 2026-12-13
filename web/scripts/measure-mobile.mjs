import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium, webkit } from 'playwright'

// Compare production builds without dev-server, network or test-runner overhead.
// Timings include browser scheduling. They are diagnostic, not device speed limits.
const useWebKit = process.argv.includes('--webkit') || process.env.SHICAI_BROWSER_CHANNEL === 'webkit'
const file = process.argv.slice(2).find(arg => !arg.startsWith('--')) || 'dist/shicai.html'
const channel = process.env.SHICAI_BROWSER_CHANNEL ||
  (existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe') ? 'chrome' : undefined)
const browser = useWebKit ? await webkit.launch() : await chromium.launch({ channel })
try {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1,
  })
  page.setDefaultTimeout(8000)
  await page.context().setOffline(true)
  await page.goto(pathToFileURL(resolve(file)).href)
  await page.locator('.mark-button:enabled').waitFor()
  const rows = await page.evaluate(async () => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
    async function afterClick(button) {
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
      if (count !== 10) {
        await afterClick(document.querySelector('.range-button'))
        const option = Array.from(document.querySelectorAll('.range-panel button'))
          .find(b => b.textContent.trim() === '近 ' + count + ' 期')
        await afterClick(option)
      }
      if (grid.querySelectorAll('.history-row').length !== count) throw new Error('未能切换到指定期数')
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
      for (let i = 0; i < 8; i++) picks.push(await afterClick(pick))
      const marks = []
      for (let i = 0; i < 4; i++) {
        marks.push(await afterClick(document.querySelector('.mark-button')))
        await afterClick(document.querySelector('.finish-marks'))
      }
      rows.push({ count, scrollP95: percentile(intervals, .95), pickMedian: percentile(picks, .5),
        openMarksMedian: percentile(marks, .5) })
    }
    return rows
  })
  console.log(JSON.stringify({ engine: browser.browserType().name(), version: browser.version(), file, ms: rows }))
} finally {
  await browser.close()
}
