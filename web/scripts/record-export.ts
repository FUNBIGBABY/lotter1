import { getSession } from '../src/data/authApi'
import { readGuestRecords, type GuestRecords } from '../src/data/guestRecords'
import { encodeMigrationFile } from '../src/data/migrationFile'
import { getSheet } from '../src/data/sheetApi'
import { copyIssue, getChanges } from '../src/data/syncApi'
import { accountEnabled, personal, profileLabel } from '../src/trialModes'

class Notice extends Error {}

// No identity or session material in the source key. Existing server rows have
// their own UUIDs. Primary drafts only have an issue key on the changes feed.
async function stableId(...parts: unknown[]) {
  const input = JSON.stringify(['shicai-records-v1', location.origin, profileLabel, ...parts])
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input)))
  bytes[6] = (bytes[6] & 15) | 128
  bytes[8] = (bytes[8] & 63) | 128
  return [...bytes.slice(0, 16)].map((n, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') +
    n.toString(16).padStart(2, '0')).join('')
}

async function profileRecords(signal: AbortSignal): Promise<GuestRecords> {
  const { csrf, email, stage } = await getSession(signal)
  if (!email || stage !== 'write') throw new Notice(personal
    ? '个人服务尚未就绪，请先返回首页。' : '请先回到本入口登录原账号，确认号码单可用后再导出。')
  const changed = new Notice('读取期间记录有变化，请等待保存完成后再导出。')
  const { changes, cursor, reset, more } = await getChanges(csrf, undefined, signal)
  if (!reset || more) throw changed
  const records: GuestRecords = { sourceId: await stableId(), picks: [], drafts: [], favorites: [], analyses: [] }
  // Read a full snapshot, fetch each sheet in turn and verify the cursor
  // again. A concurrent write, deletion or account switch cancels the file.
  for (const row of changes) {
    const issue = row.key
    if (row.entity === 'sheet' && !row.removed) {
      const sheet = await getSheet(issue, csrf, signal)
      if (sheet.version !== row.version) throw changed
      for (const { id, reds, blue, origin } of sheet.picks) records.picks.push({ id, issue, reds: [...reds], blue, origin })
    } else if (row.entity === 'draft' && row.value && !copyIssue(issue)) {
      const { origin, pick, locked, excluded } = row.value
      const value = {
        origin, pick: { reds: [...pick.reds], blue: pick.blue },
        locked: { reds: [...locked.reds], blue: locked.blue },
        excluded: { reds: [...excluded.reds], blues: [...excluded.blues] },
      }
      records.drafts.push({ id: await stableId(issue, value), issue, value })
    } else if (row.entity === 'favorite' && row.value) {
      const { name, reds, blue } = row.value
      records.favorites.push({ id: row.key, value: { name, reds: [...reds], blue } })
    } else if (row.entity === 'analysis' && row.value?.marks.length) {
      const { startCode, endCode, connected, marks } = row.value
      records.analyses.push({ issue, value: { startCode, endCode, connected, marks: [...marks] } })
    }
  }
  const check = await getChanges(csrf, cursor, signal)
  if (check.reset || check.more || check.cursor !== cursor || check.changes.length) throw changed
  return records
}

function download(records: GuestRecords, filename: string) {
  const { picks, drafts, favorites, analyses } = records
  const marks = analyses.reduce((sum, row) => sum + row.value.marks.length, 0)
  if (!picks.length && !drafts.length && !favorites.length && !marks) {
    throw new Notice('这里没有可导出的记录。请核对浏览器、入口和号码单。')
  }
  let text: string
  try { text = encodeMigrationFile(records) }
  catch { throw new Notice('记录不完整、格式不支持或文件超过 4 MB，未生成文件。原记录保持不变。') }
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
  link.download = filename
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(link.href), 60000)
  return '已请求下载「' + filename + '」，含 ' + picks.length + ' 注号码、' + drafts.length +
    ' 份主草稿、' + favorites.length + ' 组收藏和 ' + marks + ' 个标记。请检查下载列表。'
}

const status = document.querySelector<HTMLElement>('[role=status]')!
const buttons = [...document.querySelectorAll('button')]
const local = location.protocol === 'http:' && location.hostname === '127.0.0.1' && location.port && top === window
if (!local) {
  status.textContent = '请在本机浏览器地址栏直接打开原入口的 /migrate.html。'
} else {
  for (const button of buttons) {
    button.disabled = false
    button.addEventListener('click', async event => {
      if (!event.isTrusted || button.disabled) return
      for (const element of buttons) element.disabled = true
      status.textContent = '正在核对已保存的记录…'
      const controller = new AbortController()
      const timer = window.setTimeout(() => controller.abort(), 60000)
      const profile = accountEnabled && button.id === 'profile'
      try {
        const records = profile ? await profileRecords(controller.signal) : await readGuestRecords()
        controller.signal.throwIfAborted()
        status.textContent = download(records, (profile ? profileLabel : '本机') + '记录.json')
      } catch (error) {
        status.textContent = error instanceof Notice ? error.message :
          '没有生成文件。请核对原入口是否可用、记录是否完整，稍后再试。'
      } finally {
        clearTimeout(timer)
        for (const element of buttons) element.disabled = false
      }
    })
  }
}
