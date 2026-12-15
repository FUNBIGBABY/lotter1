// Only the feedback form is persisted and exported. The app's records stay private.
const tasks = [
  ['走势与转屏', '试试近 10、30、100 期。从红 01 横滑至蓝 16，转成横屏。检查列头、号码和连线是否对齐，滑动时有无卡顿或误选。'],
  ['圈号与画线', '回到近 10 期。进入标记模式，圈住上期红 05，再从这里画线到下一期红 08。点「完成」，确认没有意外选号。'],
  ['五注和半注草稿', '第一注选 01 05 08 15 23 30 + 08，再随机加入四注。另选三个红球留在草稿。等选号和标记都保存后刷新，检查五注顺序、草稿和标记。'],
  ['找到保存的图片', '点「保存图片」，试用下载、长按或系统分享。在文件或相册中打开图片，确认只有五行球号，顺序正确，图片和文件名都没有站点名称。请记录保存方式和找到图片的位置。'],
  ['模拟核对', '从号码单进入模拟核对，输入 01 03 05 15 21 22 + 08。第一注应中三个红球和蓝球。把模拟蓝球换成 09 再核对，红球命中数应不变。'],
]
const options = ['未测', '通过', '有问题']
const optional = [...options, '不适用']
const locations = ['未测', '相册', '文件', '下载目录', '其他位置', '有问题', '不支持']
const checks = [
  ['empty', '空单提示', options], ['one', '一注可读', options],
  ['five', '仅含五注', options], ['long', '31 注分张与顺序', options],
  ['abort', '取消系统分享', optional], ['fallback', '没有分享时仍能保存', optional],
]
const routes = [
  ['png', '下载图片', locations], ['press', '长按保存', locations],
  ['share', '系统分享', locations], ['zip', '下载全部 ZIP', locations],
]
const images = [...checks, ...routes]
const key = 'shicai-mobile-notes-v1'
const el = id => document.getElementById('trial-' + id)
const form = document.querySelector('#mobile-trial form')
el('start').onclick = () => {
  const trial = document.getElementById('mobile-trial')
  trial.open = true
  // A reload can restore the old scroll position while the chart lays out.
  // Keep the native link and realign the form after the next layout.
  requestAnimationFrame(() => trial.scrollIntoView({ block: 'start' }))
}

for (const [id, rows] of [['checks', checks], ['locations', routes]]) {
  el(id).innerHTML = rows.map(([name, title, choices]) => `
    <label class="trial-line">${title}<select id="trial-${name}">
      ${choices.map(value => `<option>${value}</option>`).join('')}
    </select></label>`).join('')
}

el('tasks').innerHTML = tasks.map(([title, action], i) => `
  <fieldset>
    <legend>${i + 1}. ${title}</legend>
    <p>${action}</p>
    <div class="trial-choices">
      ${options.map((option, j) => `<label><input type="radio" name="step${i}" value="${option}"
        ${j === 0 ? 'checked' : ''}>${option}</label>`).join('')}
    </div>
    <textarea aria-label="${title}反馈" rows="2" maxlength="600" placeholder="可选填操作过程和遇到的问题"></textarea>
  </fieldset>`).join('')
const fields = [...form.querySelectorAll('fieldset')]
const read = () => ({
  device: el('device').value.trim(),
  platform: el('platform').value,
  images: Object.fromEntries(images.map(([name]) => [name, el(name).value])),
  imageNote: el('image-note').value.trim(),
  steps: fields.map((field, i) => ({
    status: form.elements.namedItem('step' + i).value,
    note: field.querySelector('textarea').value.trim(),
  })),
})

function progress(data) {
  const done = data.steps.filter(s => s.status !== '未测').length
  el('progress').textContent = '已测 ' + done + ' / ' + tasks.length
  const recorded = Object.values(data.images).filter(value => value !== '未测').length
  el('image-progress').textContent = '已记录 ' + recorded + ' / ' + images.length
  el('result').textContent = ''
  el('manual').value = ''
  el('manual').hidden = true
  el('confirm').hidden = true
}

try {
  const saved = JSON.parse(localStorage.getItem(key))
  if (saved) {
    if (typeof saved.device === 'string') el('device').value = saved.device
    if ([...el('platform').options].some(o => o.value === saved.platform)) el('platform').value = saved.platform
    for (const [name, , choices] of images) {
      if (choices.includes(saved.images?.[name])) el(name).value = saved.images[name]
    }
    if (typeof saved.imageNote === 'string') el('image-note').value = saved.imageNote
    fields.forEach((field, i) => {
      const step = saved.steps?.[i]
      if (options.includes(step?.status)) form.elements.namedItem('step' + i).value = step.status
      if (typeof step?.note === 'string') field.querySelector('textarea').value = step.note
    })
    el('storage').textContent = '已恢复本机试用记录'
  }
} catch {
  el('storage').textContent = '无法读取本机记录，请在刷新前导出报告。'
}
progress(read())

form.oninput = () => {
  const data = read()
  progress(data)
  try {
    localStorage.setItem(key, JSON.stringify(data))
    el('storage').textContent = '试用记录已保存在本机'
  } catch {
    el('storage').textContent = '试用记录未保存，请在刷新前导出报告。'
  }
}
form.onsubmit = event => event.preventDefault()
el('clear').onclick = () => { el('confirm').hidden = false }
el('cancel').onclick = () => { el('confirm').hidden = true }
el('reset').onclick = () => {
  try {
    localStorage.removeItem(key)
    el('storage').textContent = '试用记录已清空'
  } catch {
    el('storage').textContent = '本页反馈已清空，无法确认本机记录是否清除。'
  }
  form.reset()
  progress(read())
}

function feedback(note) {
  return note ? '\n\n    ' + note.replaceAll('\n', '\n    ') : ''
}

function report() {
  const { device, steps, platform, images: answers, imageNote } = read()
  const sections = steps.map(({ status, note }, i) => {
    return '## ' + (i + 1) + '. ' + tasks[i][0] + ' · ' + status + feedback(note)
  })
  const lines = rows => rows.map(([name, title]) => '- ' + title + ' · ' + answers[name]).join('\n')
  return ['# 拾彩手机试用报告', '设备与浏览器\n\n    ' + (device || '未填写'),
    '试用环境 · ' + platform,
    '导出时窗口尺寸 ' + innerWidth + ' × ' + innerHeight + ' CSS 像素',
    el('progress').textContent, ...sections,
    '## G08 图片保存 · ' + el('image-progress').textContent, lines(checks),
    '### 实际打开图片的位置', lines(routes), '### 图片保存反馈' + feedback(imageNote),
  ].join('\n\n') + '\n'
}

el('download').onclick = () => {
  const link = document.createElement('a')
  const text = report()
  try {
    link.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }))
    link.download = '拾彩手机试用报告.md'
    document.body.append(link)
    link.click()
    el('result').textContent = '已请求下载，请检查下载列表。也可复制报告。'
  } catch {
    manual(text)
  } finally {
    link.remove()
    if (link.href) setTimeout(() => URL.revokeObjectURL(link.href), 30000)
  }
}
function manual(text) {
  el('result').textContent = '请长按下方文字复制报告。'
  el('manual').value = text
  el('manual').hidden = false
  el('manual').select()
}
el('copy').onclick = async () => {
  const text = report()
  try {
    await navigator.clipboard.writeText(text)
    el('result').textContent = '试用报告已复制'
    el('manual').hidden = true
  } catch {
    manual(text)
  }
}
