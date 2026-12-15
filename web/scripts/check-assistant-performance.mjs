// I12. Only inspect generated assets as bytes. Timings run the checked-out
// domain code against public fixtures, without starting Vite or a browser.
import assert from 'node:assert/strict'
import { lstat, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build } from 'esbuild'

const web = join(import.meta.dirname, '..')

export async function measureBuild(root, conversation) {
  const assets = join(root, 'assets')
  assert.ok((await lstat(assets)).isDirectory() && (await lstat(join(root, 'index.html'))).isFile())
  const html = await readFile(join(root, 'index.html'), 'utf8')
  const groups = conversation ? ['index', 'ConversationTrial', 'AccountAccess', 'Replay'] : ['index']
  const files = await readdir(assets, { withFileTypes: true })
  // Reject missing or stale chunks. Summing an old and a new build together
  // would give misleading results, particularly for the lazy account screens.
  assert.equal(files.length, groups.length * 2)
  const result = { entry: {}, lazy: {}, total: { bytes: 0, gzipBytes: 0 } }
  let entry
  for (const group of groups) {
    const metrics = group === 'index' ? result.entry : (result.lazy[group] = {})
    for (const ext of ['js', 'css']) {
      const file = files.find(item => item.name.startsWith(group + '-') && item.name.endsWith('.' + ext))
      assert.ok(file?.isFile() && /^[\w-]+\.(js|css)$/.test(file.name))
      const name = 'assets/' + file.name
      if (group === 'index') assert.ok(html.includes('"/' + name + '"'))
      else assert.ok(entry.includes('"' + name + '"'))
      const data = await readFile(join(assets, file.name))
      assert.ok(data.length)
      if (ext === 'js' && group === 'index') entry = data.toString()
      if (ext === 'js' && group === (conversation ? 'ConversationTrial' : 'index')) {
        assert.ok(data.includes('策略选号'))
      }
      // Per-response gzip, not a single compressed archive of the directory.
      metrics[ext] = { bytes: data.length, gzipBytes: gzipSync(data).length }
      result.total.bytes += metrics[ext].bytes
      result.total.gzipBytes += metrics[ext].gzipBytes
    }
  }
  return result
}

async function loadDomain() {
  // Bundle local sources only. Never execute code from a supplied directory.
  const { outputFiles } = await build({
    stdin: {
      resolveDir: web,
      contents: [
        "export { previewHistory } from './src/data/preview'",
        "export { createHistory } from './src/domain/picker'",
        "export { ticketKey } from './src/domain/tickets'",
        "export { trendStats, historyMatches } from './src/domain/trendStats'",
        "export { strategyIntent } from './src/domain/strategyIntent'",
        "export { strategyPicks } from './src/domain/strategyPicks'",
        "export { compareStrategies } from './src/domain/strategyComparison'",
      ].join('\n'),
    },
    bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent',
  })
  return import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
}

// Nearest rank, as in measure-mobile. No machine-specific latency limit.
export function percentiles(samples) {
  assert.ok(samples.length && samples.every(n => Number.isFinite(n) && n >= 0))
  const sorted = [...samples].sort((a, b) => a - b)
  const at = p => Number(sorted[Math.ceil(p * sorted.length) - 1].toFixed(4))
  return { p50: at(.5), p95: at(.95) }
}

async function measureDomain() {
  const { previewHistory, createHistory, ticketKey, trendStats, historyMatches,
    strategyIntent, strategyPicks, compareStrategies } = await loadDomain()
  const history = previewHistory.map(row => ({ ...row, resultState: 'verified' }))
  const saved = history.slice(-5).map(({ reds, blue }) => ({ reds, blue }))
  const draft = createHistory().present
  assert.equal(history.length, 100)
  const warmup = 20, iterations = 200
  const ms = {
    trendStats: [], historyMatches: [], strategyIntent: [], strategyPicks: [], compareStrategies: [], strategyTotal: [],
  }
  let previous = []
  for (let i = 0; i < warmup + iterations; i++) {
    const start = performance.now()
    const stats = trendStats(history)
    const statsEnd = performance.now()
    const matches = historyMatches(stats, saved.at(-1))
    const matchesEnd = performance.now()
    const intent = strategyIntent('这次不要红球 08，比较三种选号策略')
    const intentEnd = performance.now()
    const batch = strategyPicks({ ...intent, history, saved, draft, previous, preferences: [], keepPick: true, variant: i })
    const tickets = batch.picks.map(pick => pick.ticket)
    const picksEnd = performance.now()
    const summary = compareStrategies(tickets, saved, history)
    const end = performance.now()

    // Validate every invocation outside the timed region, including warm-up.
    assert.equal(stats.verified, 100)
    assert.equal(matches.rows.length, 100)
    assert.equal(matches.exact[0].draw.code, history.at(-1).code)
    assert.deepEqual(batch.picks.map(pick => pick.kind), ['balanced', 'hot', 'spread'])
    assert.ok(tickets.every(ticket => ticketKey(ticket) && !ticket.reds.includes(8)))
    assert.equal(new Set([...saved, ...tickets].map(ticketKey)).size, 8)
    assert.ok(previous.every(old => tickets.every(ticket => ticketKey(old) !== ticketKey(ticket))))
    assert.equal(summary.pairs.length, 3)
    assert.equal(summary.saved, 5)
    assert.ok(summary.rows.every(row => row.closest.total < 7))
    previous = tickets
    if (i < warmup) continue
    ms.trendStats.push(statsEnd - start)
    ms.historyMatches.push(matchesEnd - statsEnd)
    ms.strategyIntent.push(intentEnd - matchesEnd)
    ms.strategyPicks.push(picksEnd - intentEnd)
    ms.compareStrategies.push(end - picksEnd)
    ms.strategyTotal.push(end - matchesEnd)
  }
  return {
    scope: '仅测 Node 本机源码算法，不含浏览器渲染、网络、数据库和模型调用。',
    node: process.version, warmup, iterations, draws: history.length, saved: saved.length, candidates: previous.length,
    ms: Object.fromEntries(Object.entries(ms).map(([name, samples]) => [name, percentiles(samples)])),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  let stage = '构建路径'
  try {
    if (args.length !== 0 && args.length !== 2) throw new Error()
    stage = '游客助手构建'
    const assistant = await measureBuild(args[0] ?? join(web, 'dist-assistant'), false)
    stage = '账号会话构建'
    const conversation = await measureBuild(args[1] ?? join(web, 'dist-conversation'), true)
    stage = '本机算法与固定样本'
    const benchmark = await measureDomain()
    console.log(JSON.stringify({ assistant, conversation, benchmark }))
  } catch {
    console.error(stage + '检查失败。请核对当前源码和两份独立构建。运行 npm run measure:assistant -- [游客助手目录 账号会话目录]')
    process.exitCode = 1
  }
}
