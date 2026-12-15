import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'vite'

// Set the trial marker before the app opens IndexedDB. Leave the normal preview untouched.
const output = process.argv[2] ? pathToFileURL(process.argv[2] + '/') : new URL('../dist/', import.meta.url)
const read = (path, base = import.meta.url) => readFile(new URL(path, base), 'utf8')
const [app, css, script, logo, bundle] = await Promise.all([
  read('shicai.html', output), read('./mobile-trial.css'), read('./mobile-trial.js'),
  readFile(new URL('shicai.svg', output), 'base64'),
  build({
    root: fileURLToPath(new URL('..', import.meta.url)),
    logLevel: 'error',
    build: {
      write: false,
      rollupOptions: {
        input: fileURLToPath(new URL('./TrialSamples.tsx', import.meta.url)),
        output: { inlineDynamicImports: true },
      },
    },
  }),
])
const entry = bundle.output.find(file => file.type === 'chunk' && file.isEntry)
const appScript = /<script type="module">[\s\S]*?<\/script>/
if (!entry || entry.imports.length || entry.dynamicImports.length || !appScript.test(app)) {
  throw new Error('手机试用脚本无法独立运行，请检查构建结果')
}
const inline = code => '<script type="module">' + code.replace(/<\/script/gi, '<\\/script') + '</script>'
// Match the document boundaries together. The inlined bundle can itself mention <body>.
const start = /<\/head>\s*<body>/
const end = /<\/body>\s*<\/html>\s*$/
if (!app.includes('<html ') || !start.test(app) || !end.test(app)) {
  throw new Error('无法识别离线页面，请检查构建结果')
}

const notes = `
  <details id="mobile-trial" class="shell surface" open>
    <summary>手机试用记录</summary>
    <p>试用数据独立保存。报告只含你填写的内容和当前窗口尺寸，请勿填写个人信息。请为每台设备分别导出报告。</p>
    <form autocomplete="off">
      <label>设备与浏览器<input id="trial-device" placeholder="手机型号、系统和浏览器版本" maxlength="100"></label>
      <label class="trial-line">试用环境<select id="trial-platform">
        <option>未填写</option><option>iOS Safari</option><option>Android Chrome</option>
        <option>其他真机浏览器</option><option>电脑模拟</option>
      </select></label>
      <h3>图片保存 <span id="trial-image-progress"></span></h3>
      <p>用独立示例试保存，不会改动你的号码单。空单应提示先加入号码。一注和五注应清晰可读。草稿和模拟 AI 候选都含红球 33，图片里不应出现这个红球。</p>
      <div id="trial-samples"></div>
      <p>31 注应分成三张，依次为 15 行、15 行和 1 行。请按文件名顺序打开原图，确认白底上每行只有六红一蓝，无期号、页码、序号或标识。首注是 01 05 08 15 23 30 + 01，末注是 01 05 08 15 23 31 + 15。</p>
      <p>有系统分享时，先取消一次，确认预览还在且没有提示保存成功。没有分享入口时，试试下载或长按图片。</p>
      <div id="trial-checks"></div>
      <h4>实际打开图片的位置</h4>
      <p>离开网页找到图片并打开。ZIP 需解压后检查三张图片。仅看到预览或下载提示时保留「未测」。</p>
      <div id="trial-locations"></div>
      <textarea id="trial-image-note" aria-label="图片保存反馈" rows="2" maxlength="600"
        placeholder="哪一张、使用的方法、遇到的问题"></textarea>
      <h3>走势与选号 <span id="trial-progress"></span></h3>
      <div id="trial-tasks"></div>
    </form>
    <p id="trial-storage" aria-live="polite"></p>
    <div class="trial-actions">
      <button class="primary" id="trial-download">下载试用报告</button>
      <button class="secondary" id="trial-copy">复制报告</button>
    </div>
    <p id="trial-result" aria-live="polite"></p>
    <textarea id="trial-manual" aria-label="试用报告正文" rows="7" readonly hidden></textarea>
    <div class="trial-actions">
      <a href="#chart">返回走势图</a>
      <button id="trial-clear">清空试用记录</button>
    </div>
    <div id="trial-confirm" hidden>
      <p>只清空试用反馈，保留选注和标记。确认后无法恢复。</p>
      <div class="trial-actions">
        <button class="secondary" id="trial-cancel">保留反馈</button>
        <button class="primary" id="trial-reset">确认清空</button>
      </div>
    </div>
  </details>
  ${inline(script)}`

const result = app
  .replace(appScript, () => inline(entry.code.replaceAll('/shicai.svg', 'data:image/svg+xml;base64,' + logo)))
  .replace('<html ', '<html data-mobile-trial ')
  .replace('<title>', '<title>手机试用 · ')
  .replace(start, () => '<style>' + css + '</style></head>\n  <body>' +
    '<a id="trial-start" href="#mobile-trial">手机试用 · 图片保存与选号反馈 ↓</a>')
  .replace(end, () => notes + '</body>\n</html>\n')
await writeFile(new URL('shicai-mobile.html', output), result)
console.log('手机试用版已生成  dist/shicai-mobile.html')
