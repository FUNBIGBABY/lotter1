import { existsSync } from 'node:fs'
import { defineConfig } from '@playwright/test'
const systemChrome = existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
const channel = process.env.SHICAI_BROWSER_CHANNEL || (systemChrome ? 'chrome' : undefined)

export default defineConfig({
  testDir: './tests',
  globalSetup: './tests/server.ts',
  use: {
    baseURL: 'http://127.0.0.1:5184',
    browserName: channel === 'webkit' ? 'webkit' : 'chromium',
    channel: channel === 'webkit' ? undefined : channel,
    viewport: { width: 1440, height: 1000 },
    trace: 'retain-on-failure',
  },
})
