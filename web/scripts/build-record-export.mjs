import { build } from 'esbuild'
import { lstat, mkdir, rename, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

// A single static file works in an already-running trial, without replacing
// the old application bundle or restarting a disposable source database.
const [mode, flag, ...rest] = process.argv.slice(2)
if (!['assistant', 'conversation', 'personal'].includes(mode) ||
    (flag !== undefined && flag !== '--install') || rest.length) {
  throw new Error('用法 node scripts/build-record-export.mjs assistant|conversation|personal [--install]')
}
const web = new URL('../', import.meta.url)
const bundle = await build({
  entryPoints: [fileURLToPath(new URL('./record-export.ts', import.meta.url))],
  write: false, format: 'iife', bundle: true, minify: true, target: 'es2022',
  define: {
    'import.meta.env.MODE': JSON.stringify(mode), 'import.meta.env.DEV': 'false',
    // The original L02 launcher predates the persistence marker. Only this
    // read-only exporter may open both kinds of personal session.
    'import.meta.env.LEGACY_MIGRATION_EXPORT': 'true',
  },
})
const script = bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')
const profile = mode === 'personal' ? '个人' : '账号'
const html = `<!doctype html>
<html lang="zh-CN" data-draw-source="sample">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'">
  <title>导出迁移文件</title>
  <style>
    body{margin:0;padding:clamp(16px,8vw,88px) 14px;background:#faf6f1;color:#493124;font:16px/1.65 system-ui,sans-serif}
    main{max-width:32rem;margin:auto;background:white;padding:clamp(18px,5vw,36px);border-radius:20px;border:1px solid #eddccc}
    h1{font-size:1.55rem;margin:.25em 0}p{margin:.65em 0 1em;color:#705646}
    button{display:block;margin:.75rem 0;width:100%;padding:.72rem;border-radius:12px;font:inherit;font-weight:600;
      background:#fff8f3;color:#a03914;border:1px solid #f1c4af;cursor:pointer}
    button:first-of-type{background:#bd431b;color:white;border-color:#bd431b}button:hover{filter:brightness(.95)}
    button:disabled{cursor:wait;opacity:.65}button:focus-visible,a:focus-visible{outline:3px solid #824529;outline-offset:3px}
    [role=status]:not(:empty){background:#fff4e7;border-radius:12px;padding:.75em;color:#893a1a}
    a{color:#a03914}small{color:#846755;font-size:.9rem}
  </style>
</head>
<body>
  <main>
    <small>本机迁移 · 第一步</small>
    <h1>导出迁移文件</h1>
    <p>请先确认旧版已保存。每份文件包含所选号码单的各期选注、主草稿、收藏及走势图标记。原记录会保留。</p>
    ${mode === 'assistant' ? '' : `<button id="profile" disabled>导出${profile}记录</button>`}
    <button id="browser" disabled>导出本机记录</button>
    <p role="status"></p>
    <p>本机记录只包含当前浏览器在这个入口保存的号码单。请在新版个人模式中选择下载的 JSON 文件，预览后再确认导入。已截止期的选注和草稿不会补录。</p>
    <p><small>文件含收藏名称，请妥善保管。不会导出登录信息、对话、偏好或草稿副本。</small></p>
    <a href="/">返回原入口</a>
  </main>
  <script>${script}</script>
</body>
</html>
`
const target = new URL(flag === '--install'
  ? 'dist-' + (mode === 'personal' ? 'personal-db' : mode) + '/'
  : 'test-results/record-export/' + mode + '/', web)
if (!flag) await mkdir(target, { recursive: true })
if (!(await lstat(target)).isDirectory() || (flag && !(await lstat(new URL('index.html', target))).isFile())) {
  throw new Error('请先构建对应入口')
}
const temp = new URL('migrate-' + process.pid + '.tmp', target)
await writeFile(temp, html, { flag: 'wx' })
await rename(temp, new URL('migrate.html', target))
console.log(mode + ' · 已生成 migrate.html')
