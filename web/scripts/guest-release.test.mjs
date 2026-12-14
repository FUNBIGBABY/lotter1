import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

const run = promisify(execFile)
const web = join(import.meta.dirname, '..')
const guest = join(web, 'dist-guest')
const replay = join(web, 'dist-replay')
const release = (...args) => run(process.execPath, [join(web, 'scripts/guest-release.mjs'), ...args])

// Exercise the built packages and real switch command. Only damage disposable copies.
async function prepare(t, withReplay = true) {
  const root = await mkdtemp(join(tmpdir(), 'shicai-release-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, 'site')
  await release('prepare', guest, dir, ...(withReplay ? [replay] : []))
  const read = name => readFile(join(dir, name), 'utf8')
  assert.equal(JSON.parse(await read('release.json')).schema, withReplay ? 2 : 1)
  const current = () => read('public/index.html')
  const original = await readFile(join(guest, 'index.html'), 'utf8')
  assert.equal(await current(), original)
  return { dir, read, current, original }
}

test('游客包与回放包不可互换，旧版发布目录不能开启回放', async t => {
  await release('check', guest)
  await release('check-replay', replay)
  await assert.rejects(release('check', replay))
  await assert.rejects(release('check-replay', guest))
  const { dir, current, original } = await prepare(t, false)
  await assert.rejects(release('replay-on', dir))
  assert.equal(await current(), original)
})

test('回放入口只保留在站点根目录外，开关不能越过只读状态，恢复时默认关闭', async t => {
  const { dir, read, current, original } = await prepare(t)
  await assert.rejects(read('public/replay.html'), { code: 'ENOENT' })
  await release('replay-on', dir)
  assert.equal(await current(), await read('replay.html'))
  assert.notEqual(await current(), original)
  await release('readonly', dir)
  for (const action of ['replay-on', 'replay-off']) {
    await assert.rejects(release(action, dir))
    assert.equal(await current(), await read('readonly.html'))
  }
  await release('restore', dir)
  assert.equal(await current(), original)
})

test('回放脚本损坏时仍能回退游客版，重新开启失败不影响现有入口', async t => {
  const { dir, current, original } = await prepare(t)
  await release('replay-on', dir)
  const script = (await current()).match(/src="\/(assets\/[\w-]+\.js)"/)?.[1]
  assert.ok(script && !original.includes(script))
  await appendFile(join(dir, 'public', script), '/* corrupted copy */')
  await release('replay-off', dir)
  assert.equal(await current(), original)
  await assert.rejects(release('replay-on', dir), /摘要不一致/)
  assert.equal(await current(), original)
})
