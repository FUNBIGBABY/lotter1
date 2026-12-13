import { readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

// Package the local preview, which has one JS entry, one stylesheet and one logo.
const output = process.argv[2] ? pathToFileURL(process.argv[2] + '/') : new URL('../dist/', import.meta.url)
const html = await readFile(new URL('index.html', output), 'utf8')
const script = html.match(/<script [^>]*src="\/(assets\/[^"]+\.js)"[^>]*><\/script>/)
const style = html.match(/<link [^>]*href="\/(assets\/[^"]+\.css)"[^>]*>/)
if (!script || !style) throw new Error('无法识别预览入口，请检查打包配置')

const logo = await readFile(new URL('shicai.svg', output), 'base64')
const code = await readFile(new URL(script[1], output), 'utf8')
const css = await readFile(new URL(style[1], output), 'utf8')
const page = html
  .replace(script[0], () => '<script type="module">' + code.replace(/<\/script/gi, '<\\/script') + '</script>')
  .replace(style[0], () => '<style>' + css + '</style>')
  .replaceAll('/shicai.svg', 'data:image/svg+xml;base64,' + logo)

await writeFile(new URL('shicai.html', output), page)
console.log('离线演示已生成  dist/shicai.html')
