import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join } from 'node:path'
import { promisify } from 'node:util'
import type { Page, TestInfo } from '@playwright/test'

const run = promisify(execFile)
const release = (...args: string[]) => run(process.execPath, ['scripts/guest-release.mjs', ...args])
const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml',
}

// Build with the real production mode. Serve all revisions on one loopback
// origin, switching the actual index file without clearing the visitor database.
export async function guestSite(page: Page, info: TestInfo, options: { replay?: boolean } = {}) {
  const output = info.outputPath('guest')
  const directory = info.outputPath('release')
  const env = { ...process.env, NODE_ENV: 'production' }
  await run(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--mode', 'guest',
    '--outDir', output, '--logLevel', 'error'], { env })
  if (options.replay) {
    const replay = info.outputPath('replay')
    await run(process.execPath, ['scripts/build-replay.mjs', '--outDir', replay], { env })
    await release('prepare', output, directory, replay)
  } else await release('prepare', output, directory)
  const server = createServer(async (request, response) => {
    const path = request.url?.split('?')[0] ?? ''
    const name = path === '/' ? '/index.html' : path
    if (!/^\/(?:index\.html|readonly\.html|shicai\.svg|assets\/[\w-]+\.(?:js|css))$/.test(name)) {
      response.writeHead(404).end()
      return
    }
    try {
      const content = await readFile(join(directory, 'public', name))
      response.writeHead(200, { 'Content-Type': types[extname(name)], 'Cache-Control': 'no-store' }).end(content)
    } catch {
      response.writeHead(404).end()
    }
  })
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  page.once('close', () => { server.close(); server.closeAllConnections() })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('缺少本机验收端口')
  return {
    url: 'http://127.0.0.1:' + address.port + '/',
    rollback: async () => { await release('readonly', directory) },
    restore: async () => { await release('restore', directory) },
    enableReplay: async () => { await release('replay-on', directory) },
    disableReplay: async () => { await release('replay-off', directory) },
  }
}
