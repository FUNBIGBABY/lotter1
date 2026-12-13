import { readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

// Set the trial marker before the app opens IndexedDB. Leave the normal preview untouched.
const output = process.argv[2] ? pathToFileURL(process.argv[2] + '/') : new URL('../dist/', import.meta.url)
const read = (path, base = import.meta.url) => readFile(new URL(path, base), 'utf8')
const [app, css, script] = await Promise.all([
  read('shicai.html', output), read('./mobile-trial.css'), read('./mobile-trial.js'),
])
// Match the document boundaries together. The inlined bundle can itself mention <body>.
const start = /<\/head>\s*<body>/
const end = /<\/body>\s*<\/html>\s*$/
if (!app.includes('<html ') || !start.test(app) || !end.test(app)) {
  throw new Error('无法识别离线页面，请检查构建结果')
}

const notes = `
  <details id="mobile-trial" class="shell surface" open>
    <summary>手机试用记录 <span id="trial-progress"></span></summary>
    <p>按顺序试用，每项完成后回到页末记录。试用数据独立保存。报告只含你填写的内容和当前窗口尺寸，请勿填写个人信息。</p>
    <form autocomplete="off">
      <label>设备与浏览器<input id="trial-device" placeholder="例如 安卓手机、Chrome" maxlength="100"></label>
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
  <script type="module">${script.replace(/<\/script/gi, '<\\/script')}</script>`

const result = app
  .replace('<html ', '<html data-mobile-trial ')
  .replace('<title>', '<title>手机试用 · ')
  .replace(start, () => '<style>' + css + '</style></head>\n  <body>' +
    '<a id="trial-start" href="#mobile-trial">手机试用 · 查看五项任务与反馈 ↓</a>')
  .replace(end, () => notes + '</body>\n</html>\n')
await writeFile(new URL('shicai-mobile.html', output), result)
console.log('手机试用版已生成  dist/shicai-mobile.html')
