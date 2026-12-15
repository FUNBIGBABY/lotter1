import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
import { measureBuild, percentiles } from './check-assistant-performance.mjs'

const script = join(import.meta.dirname, 'check-assistant-performance.mjs')
const run = (...args) => promisify(execFile)(process.execPath, [script, ...args])

async function fixture(t, conversation = false) {
  const root = await mkdtemp(join(tmpdir(), 'shicai-performance-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, 'assets')
  await mkdir(dir)
  const html = '<script src="/assets/index-1.js"></script><link href="/assets/index-2.css">'
  await writeFile(join(root, 'index.html'), html)
  const files = new Map()
  const lazy = conversation ? ['ConversationTrial', 'AccountAccess', 'Replay'] : []
  for (const name of lazy) {
    files.set(name + '-1.js', '// 策略选号 ' + name)
    files.set(name + '-2.css', '/* ' + name + ' */')
  }
  // File contents are never executed, even with a custom build directory.
  const refs = [...files.keys()].map(name => 'assets/' + name)
  files.set('index-1.js', 'throw Error("private-fixture"); // 策略选号 ' + JSON.stringify(refs))
  files.set('index-2.css', 'body { color: red }')
  for (const [name, source] of files) await writeFile(join(dir, name), source)
  return { root, dir, files }
}

test('按最近秩计算中位数与 P95，拒绝空值或无效耗时', () => {
  const times = Array.from({ length: 20 }, (_, i) => 20 - i)
  assert.deepEqual(percentiles(times), { p50: 10, p95: 19 })
  assert.equal(times[0], 20)
  assert.deepEqual(percentiles([0]), { p50: 0, p95: 0 })
  for (const values of [[], [-1], [Infinity], [NaN]]) assert.throws(() => percentiles(values))
})

test('按 JS 与 CSS 分别 gzip，入口和每一组异步资源只合计一次', async t => {
  const { root, files } = await fixture(t, true)
  const { entry, lazy, total } = await measureBuild(root, true)
  let bytes = 0, gzipBytes = 0
  for (const [name, source] of files) {
    const [group, ext] = name.split(/-\d\./)
    const row = (group === 'index' ? entry : lazy[group])[ext]
    assert.equal(row.bytes, Buffer.byteLength(source))
    assert.equal(row.gzipBytes, gzipSync(source).length)
    bytes += row.bytes
    gzipBytes += row.gzipBytes
  }
  assert.deepEqual(total, { bytes, gzipBytes })
})

test('拒绝混用试用包、漏打异步引用和残留旧文件', async t => {
  const guest = await fixture(t)
  const account = await fixture(t, true)
  await assert.rejects(measureBuild(guest.root, true))
  await assert.rejects(measureBuild(account.root, false))
  await writeFile(join(account.dir, 'index-1.js'), '/* 缺失引用 */')
  await assert.rejects(measureBuild(account.root, true))
  await writeFile(join(guest.dir, 'index-old.css'), '/* 旧版 */')
  await assert.rejects(run(guest.root, account.root), error =>
    error.code === 1 && error.stdout === '' && !error.stderr.includes(guest.root))
})

test('命令行使用独立构建校验完整样本流程，报告只返回体积和聚合耗时', async t => {
  const guest = await fixture(t)
  const account = await fixture(t, true)
  const { stdout, stderr } = await run(guest.root, account.root)
  assert.equal(stderr, '')
  assert.doesNotMatch(stdout, /private-fixture|shicai-performance|2026141|不要红球/)
  const { assistant, conversation, benchmark } = JSON.parse(stdout)
  assert.deepEqual(assistant.lazy, {})
  assert.equal(Object.keys(conversation.lazy).length, 3)
  assert.equal(benchmark.draws, 100)
  assert.equal(benchmark.saved, 5)
  assert.equal(benchmark.candidates, 3)
  assert.equal(benchmark.warmup, 20)
  assert.equal(benchmark.iterations, 200)
  assert.match(benchmark.scope, /Node.*不含浏览器渲染、网络/)
  for (const name of ['trendStats', 'historyMatches', 'strategyIntent', 'strategyPicks', 'compareStrategies', 'strategyTotal']) {
    const { p50, p95 } = benchmark.ms[name]
    assert.ok(Number.isFinite(p50) && Number.isFinite(p95) && p50 >= 0 && p95 >= p50)
  }
})
