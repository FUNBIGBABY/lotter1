// Operate on a dedicated static release only. No API credentials, database or
// server configuration are needed. Only the entry HTML changes during a switch.
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const asset = /^assets\/[A-Za-z0-9_-]+\.(?:css|js)$/
const blocked = /演示|试用|模拟|示例|演练|登录|注册|账号|AI\s*(?:助手|选号|预测)|deepseek|data-rollover-trial|shicai-(?:mobile|demo|api-sample)|\/api\/(?!v1\/(?:state|draws)\b)/i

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

async function inspect(root) {
  const names = await readdir(root)
  if (names.sort().join() !== 'assets,index.html,readonly.html,shicai.svg' ||
    !(await lstat(join(root, 'assets'))).isDirectory()) throw new Error('游客目录缺少文件或混入了额外文件')
  const files = new Map()
  for (const name of ['index.html', 'readonly.html', 'shicai.svg',
    ...(await readdir(join(root, 'assets'))).map(file => 'assets/' + file)]) {
    if (name.startsWith('assets/') && !asset.test(name)) throw new Error('未知静态资源 ' + name)
    const bytes = await regular(join(root, name))
    const found = bytes.toString().match(blocked)
    if (!bytes.length || found) throw new Error('游客构建检查失败 ' + name + ' ' + (found?.[0] || '空文件'))
    files.set(name, bytes)
  }
  for (const html of ['index.html', 'readonly.html']) {
    const paths = dependencies(files.get(html).toString())
    if (!paths.every(name => files.has(name))) throw new Error('入口引用缺失资源 ' + html)
    const scripts = paths.filter(path => path.endsWith('.js')).map(path => files.get(path).toString()).join('')
    if (!scripts.includes('shicai-api-snapshot') || !scripts.includes('本机号码单') ||
      scripts.includes('/api/v1/state') !== (html === 'index.html')) throw new Error('入口与数据源不匹配 ' + html)
  }
  return files
}

async function prepare(files, directory) {
  await mkdir(directory) // Never adopt an existing site or overwrite a release.
  const root = join(directory, 'public')
  await mkdir(join(root, 'assets'), { recursive: true })
  const hashes = {}
  for (const [name, bytes] of files) {
    hashes[name] = hash(bytes)
    if (name.endsWith('.html')) await writeFile(join(directory, name), bytes, { flag: 'wx' })
    if (name !== 'index.html') await writeFile(join(root, name), bytes, { flag: 'wx' })
  }
  await writeFile(join(directory, 'release.json'), JSON.stringify({ schema: 1, hashes }, null, 2), { flag: 'wx' })
  await activate(directory, 'index.html')
}

async function activate(directory, page) {
  const root = join(directory, 'public')
  const { schema, hashes } = JSON.parse(await regular(join(directory, 'release.json')))
  if (schema !== 1 || !(await lstat(root)).isDirectory() ||
      !(await lstat(join(root, 'assets'))).isDirectory()) throw new Error('发布目录不兼容')
  const html = await regular(join(directory, page))
  if (hash(html) !== hashes[page]) throw new Error('入口摘要不一致')
  // A broken main script must not prevent activating the independent reader.
  for (const path of dependencies(html.toString())) {
    if (hash(await regular(join(root, path))) !== hashes[path]) throw new Error('静态资源摘要不一致 ' + path)
  }
  const temp = join(directory, randomUUID() + '.tmp')
  await writeFile(temp, html, { flag: 'wx' })
  await rename(temp, join(root, 'index.html'))
  console.log('当前入口', page, hash(html))
}

const [action, directory, target] = process.argv.slice(2)
if (action === 'check' || action === 'prepare') {
  const files = await inspect(directory)
  console.log('已核验游客版', files.size, '个文件，入口 SHA-256', hash(files.get('index.html')))
  if (action === 'prepare') await prepare(files, target)
} else if (action === 'readonly' || action === 'restore') {
  await activate(directory, action === 'readonly' ? 'readonly.html' : 'index.html')
} else {
  throw new Error('使用 check 构建目录、prepare 构建目录 新发布目录、readonly 发布目录 或 restore 发布目录')
}
