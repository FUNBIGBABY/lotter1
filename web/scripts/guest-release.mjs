// Operate on a dedicated static release only. No API credentials, database or
// server configuration are needed. Only the entry HTML changes during a switch.
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const asset = /^assets\/[A-Za-z0-9_-]+\.(?:css|js)$/
const blocked = /演示|试用|模拟|示例|演练|登录|注册|账号|AI\s*(?:助手|选号|预测)|deepseek|data-rollover-trial|shicai-(?:mobile|demo|api-sample)|\/api\/(?!v1\/(?:(?:state|draws)\b|replay\/))/i
const replayOnly = /\/api\/v1\/replay\/|shicai-replays|揭晓结果|开始回放/

async function regular(path) {
  if (!(await lstat(path)).isFile()) throw new Error('需要普通文件 ' + path)
  return readFile(path)
}

function dependencies(html) {
  const paths = [...html.matchAll(/(?:href|src)="([^"]+)"/g)].map(match => match[1])
  if (!paths.some(path => path.endsWith('.js')) || !paths.some(path => path.endsWith('.css')) ||
    paths.some(path => path !== '/shicai.svg' && !(path.startsWith('/') && asset.test(path.slice(1))))) {
    throw new Error('入口包含未知资源或缺少脚本和样式')
  }
  return paths.map(path => path.slice(1))
}

async function inspect(root, replay = false) {
  const pages = replay ? ['index.html'] : ['index.html', 'readonly.html']
  const names = await readdir(root)
  if (names.sort().join() !== ['assets', ...pages, 'shicai.svg'].join() ||
    !(await lstat(join(root, 'assets'))).isDirectory()) throw new Error('游客目录缺少文件或混入了额外文件')
  const files = new Map()
  for (const name of [...pages, 'shicai.svg',
    ...(await readdir(join(root, 'assets'))).map(file => 'assets/' + file)]) {
    if (name.startsWith('assets/') && !asset.test(name)) throw new Error('未知静态资源 ' + name)
    const bytes = await regular(join(root, name))
    const text = bytes.toString()
    const found = text.match(blocked) || (!replay && text.match(replayOnly))
    if (!bytes.length || found) throw new Error('游客构建检查失败 ' + name + ' ' + (found?.[0] || '空文件'))
    files.set(name, bytes)
  }
  for (const html of pages) {
    const paths = dependencies(files.get(html).toString())
    if (!paths.every(name => files.has(name))) throw new Error('入口引用缺失资源 ' + html)
    const scripts = paths.filter(path => path.endsWith('.js')).map(path => files.get(path).toString()).join('')
    if (!scripts.includes('shicai-api-snapshot') || !scripts.includes('本机号码单') ||
      scripts.includes('/api/v1/state') !== (html === 'index.html')) throw new Error('入口与数据源不匹配 ' + html)
    if (replay && (new Set(paths).size !== files.size - 1 ||
      !['/api/v1/replay/', 'shicai-replays', '开始回放', '揭晓结果'].every(key => scripts.includes(key)))) {
      throw new Error('回放入口或资源清单不完整')
    }
  }
  return files
}

async function prepare(files, directory, replay) {
  if (replay) {
    for (const [name, bytes] of replay) {
      const path = name === 'index.html' ? 'replay.html' : name
      if (files.has(path) && !files.get(path).equals(bytes)) throw new Error('不同版本的同名资源 ' + path)
      files.set(path, bytes)
    }
  }
  await mkdir(directory) // Never adopt an existing site or overwrite a release.
  const root = join(directory, 'public')
  await mkdir(join(root, 'assets'), { recursive: true })
  const hashes = {}
  for (const [name, bytes] of files) {
    hashes[name] = hash(bytes)
    if (name.endsWith('.html')) await writeFile(join(directory, name), bytes, { flag: 'wx' })
    if (name !== 'index.html' && name !== 'replay.html') await writeFile(join(root, name), bytes, { flag: 'wx' })
  }
  const schema = replay ? 2 : 1
  await writeFile(join(directory, 'release.json'), JSON.stringify({ schema, hashes }, null, 2), { flag: 'wx' })
  await activate(directory, 'index.html')
}

async function verifiedEntry(directory, hashes, page) {
  const html = await regular(join(directory, page))
  if (hash(html) !== hashes[page]) throw new Error('入口摘要不一致')
  // A broken main script must not prevent activating the independent reader.
  for (const path of dependencies(html.toString())) {
    if (hash(await regular(join(directory, 'public', path))) !== hashes[path]) throw new Error('静态资源摘要不一致 ' + path)
  }
  return html
}

async function activate(directory, page, switchingReplay = false) {
  const root = join(directory, 'public')
  const { schema, hashes } = JSON.parse(await regular(join(directory, 'release.json')))
  if (![1, 2].includes(schema) || !(await lstat(root)).isDirectory() ||
      !(await lstat(join(root, 'assets'))).isDirectory()) throw new Error('发布目录不兼容')
  if (switchingReplay) {
    if (schema !== 2) throw new Error('该发布包未准备回放入口')
    const current = hash(await regular(join(root, 'index.html')))
    if (![hashes['index.html'], hashes['replay.html']].includes(current)) {
      throw new Error('当前入口只读或未通过核验，请先排查并恢复游客版')
    }
    // Do not enable a feature if its fallback is already damaged.
    if (page === 'replay.html') await verifiedEntry(directory, hashes, 'index.html')
  }
  const html = await verifiedEntry(directory, hashes, page)
  const temp = join(directory, randomUUID() + '.tmp')
  await writeFile(temp, html, { flag: 'wx' })
  await rename(temp, join(root, 'index.html'))
  console.log('当前入口', page, hash(html))
}

const [action, directory, target, replayDir, ...extra] = process.argv.slice(2)
if (action === 'prepare' && directory && target && !extra.length) {
  await prepare(await inspect(directory), target, replayDir ? await inspect(replayDir, true) : null)
} else if (directory && !target && (action === 'check' || action === 'check-replay')) {
  const replay = action === 'check-replay'
  const files = await inspect(directory, replay)
  console.log(replay ? '已核验回放版' : '已核验游客版', files.size, '个文件，入口 SHA-256', hash(files.get('index.html')))
} else if (directory && !target && (action === 'readonly' || action === 'restore')) {
  await activate(directory, action === 'readonly' ? 'readonly.html' : 'index.html')
} else if (directory && !target && (action === 'replay-on' || action === 'replay-off')) {
  await activate(directory, action === 'replay-on' ? 'replay.html' : 'index.html', true)
} else {
  throw new Error('使用 check 或 check-replay 构建目录、prepare 游客目录 新发布目录 [回放目录]、replay-on、replay-off、readonly 或 restore 发布目录')
}
