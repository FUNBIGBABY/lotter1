import { agentTextLimit, periodCount, textProblem } from './assistantQuestion'
import { unifiedEntry } from '../trialModes'

export type PlanChange = {
  kind: 'edit' | 'undo' | 'compare'
  group?: number
  revision?: number
  other?: number
  position?: number
  color?: 'red' | 'blue'
  remove?: number
  replacement?: number
  notice?: string
}

const editHint = '一次只改一注中的一颗球，例如「第二注蓝球改成 09」或「第三注红球 08 换成 16」。'
const undoHint = '请单独说「撤销上次修改」或「第 1 组恢复到第 1 版」。'
const compareHint = '请对比同一组的两个版本，例如「对比第 1 组第 1 版和第 2 版」。'
const ordinal = /第([+负.\d零一二三四五六七八九十百千两-]+)个?(组|套|方案|注|版本?)/g
const beforeAfter = /(?:修改|改动|改号|换号|换球|更改|调整|改|换)之?([前后])/g
const first = /原(?:始)?版(?:本)?|(?:最初|最早|初始)的?(?:一版|版本?)|初版/
// A request to leave the remaining tickets alone is not another edit.
// Require an explicit "other" scope, so "别改第二注" is never discarded.
const others = '(?:其[余他它]|剩下|另外)[一二两三四1-4]?注'
const unchanged = new RegExp('(?:(?:别|不要|不用)(?:改|动|换)' + others + '|' +
  others + '(?:都|全部)?(?:不变|别动|不要动|别改|不要改|别换|不要换))$')

function readEdit(query: PlanChange, words: string): PlanChange {
  const fail = (notice = editHint): PlanChange => ({ kind: 'edit', notice })
  if (!query.position) return fail()
  const keep = /(?:保持)?(?:其[余他它]|别的|剩下|另外)(?:[五六56][个颗]?|各)?(?:号码|球|[红蓝]球|注)?(?:都|全部)?(?:保持)?(?:原样|不变|别动|不动|不要动|别改|不改|不要改|别换|不换|不要换)/g
  const same = /([红蓝])球(?:都|全部)?(?:保持)?(?:不变|别动|不动|不要动|别改|不改|别换|不换)/g
  const changes = words.replace(/吗$/, '').replace(unchanged, '').replace(keep, '')
  const line = changes.replace(same, '')
    .replace(/^(?:挺好|很好|不错|挺不错|蛮好|很满意|挺满意)/, '')
    .replace(/^(?:能不能|可不可以|能否|可以|能)(?:帮我|给我)?/, '')
    .replace(/^(?:只(?:需要|要|用)?|仅|就)?(?:把|将|给)?(?:只|仅)?/, '')
    .replace(/^它(?=[红蓝]球)/, '')
    .replace(/^(?:修改|更改|改|替换|换|调整|调)([红蓝]球?(?:\d{1,2})?)(?:为|成|到|至)/, '$1改成')
    .replace(/^(?:更换|换掉|换|改)(?:[一1]?[个颗]|一下)?([红蓝]球?)$/, '$1换掉')
    .replace(/^换掉([红蓝]球?\d{1,2})$/, '$1换掉')
  const match = line.match(/^([红蓝])球?([\d零一二三四五六七八九十两]+号?)?(?:(?:换|替换|改|修改|更改|调|调整)(?:成|为|到|至|(?=\d))([红蓝]球?)?([\d零一二三四五六七八九十两]+)号?|(?:换|改)(?:掉|一下|[一1]?[个颗])|更换)$/)
  if (!match) return fail()
  const [, color, oldBall, newColor, newBall] = match
  if (newColor && newColor[0] !== color) return fail('换号需要保持球色不变。')
  if (changes.match(same)?.some(item => item.startsWith(color))) return fail('要更换的球色也被要求保留，请核对。')
  const red = color === '红'
  if (red && !oldBall) return fail('请注明要换掉的红球，例如「第二注红球 08 换成 16」。')
  query.color = red ? 'red' : 'blue'
  for (const [key, value] of [['remove', oldBall], ['replacement', newBall]] as const) {
    if (!value) continue
    const n = periodCount(value.replace(/号$/, ''))
    if (!Number.isInteger(n) || n < 1 || n > (red ? 33 : 16) || /^\d{3}/.test(value)) {
      return fail(red ? '红球范围为 01–33。' : '蓝球范围为 01–16。')
    }
    query[key] = n
  }
  return query.remove != null && query.remove === query.replacement ? fail('新旧号码相同，请换一个号码。') : query
}

// Read pure change requests only. A numbered ticket in a new batch, a recall
// question and a single-ticket follow-up all have their own existing routes.
export function parsePlanChange(text: string, unified = unifiedEntry): PlanChange | undefined {
  const line = text.normalize('NFKC').replace(/(\d)[\s,]+(?=\d)/g, '$1、').replace(/\s/g, '')
    .replace(/[,;。!?·]+$/, '').replace(/([红蓝])色球/g, '$1球')
  if (!line || /号码单|已(?:保)?存|草稿|偏好|策略|收藏|保存|上图/.test(line)) return
  const action = line.replace(beforeAfter, '$1')
  const version = /版|改动|修改|改号|改前|改后|原来和现在/.test(line)
  const undo = /撤销|撤回|还原|恢复|退回|回退|回到|改回|换回/.test(line) &&
    (version || /撤销|撤回|上一步/.test(line))
  const compare = /比较|对比|差异|区别|哪里不同|哪些不同|哪里变了|改了什么/.test(line) &&
    (version || /^(?:请|帮我|再|请再)?(?:比较|对比)(?:一下|看看)?$/.test(line))
  const edit = /第[^期]{1,16}(?:注|组|套|方案|版)/.test(line) && /改|换|调成|调到|调整/.test(action)
  if (!undo && !compare && !edit) return
  const kind = undo ? 'undo' : compare ? 'compare' : 'edit'
  const problem = textProblem(text, agentTextLimit)
  if (problem) return { kind, notice: problem }
  const query: PlanChange = { kind }
  const words = line.replace(ordinal, (_, raw: string, unit: string) => {
    const n = periodCount(raw)
    const key = unit === '注' ? 'position' : unit.startsWith('版')
      ? compare && query.revision ? 'other' : 'revision' : 'group'
    if (!Number.isSafeInteger(n) || n < 1 || (key === 'position' && n > 5) || query[key] != null) {
      query.notice = compare ? compareHint : '请核对组号、版本和注序。一次只改一注，注序从 1 到 5。'
    }
    query[key] = n
    return ' '
  })
  if (query.notice) return { kind, notice: query.notice }
  if (/\d[ ,;。·的]+\d/.test(words)) return { kind, notice: '请分开说明要更换的号码。' }
  const body = words.replace(/[ ,;。·的]/g, '').replace(/^(?:请你?|麻烦)?(?:帮我|给我|我想|我要)?/, '')
    .replace(/(?:刚才|刚刚|最新)?(?:这|那)[一1]?组|刚才|刚刚/, '').replace(/(?:吧|好吗|可以吗|谢谢)$/, '')
  if (first.test(body)) {
    if (query.revision) return { kind, notice: '请只指定一个起始版本。' }
    query.revision = 1
  }
  if (kind === 'edit') {
    const edit = body.replace(first, '')
    return readEdit(query, unified ? edit.replace(/^([把将]?)(?:上次|刚才|刚刚)(?:你)?(?:推荐|生成|选出)(?=[红蓝])/, '$1') : edit)
  }
  if (query.position) return { kind, notice: '撤销或对比以整组版本为单位，请只指定组号和版本。' }
  if (kind === 'undo') {
    const rest = body.replace(first, '')
    if (query.revision && /^(?:恢复|还原|退回|回退|回到|改回|换回)(?:到|成|至)?$/.test(rest)) return query
    if (!query.revision && /^(?:撤销|撤回|回退|退回|还原|恢复|回到|改回|换回)(?:到|成|至)?(?:上[一1]步|上[一1]?个?版本?|修改前|改前|(?:上次|刚才|这次|最后[一1]次)?(?:修改|改动|改号|换号)?)$/.test(rest)) return query
    return { kind, notice: undoHint }
  }
  if (query.revision && /上[一1]?版|修改前|改前|新旧/.test(body)) return { kind, notice: compareHint }
  const rest = body.replace(first, '').replace(beforeAfter, '$1')
    .replace(/(?:现在|当前|最新)版本?|上一?版本?|新旧版本?|两个版本|版本/g, '')
    .replace(/(?:看看?|再)?(?:对比|比较)(?:一下|看看)?|看看?/g, '')
    .replace(/(?:有(?:什么|哪些|啥))?(?:差异|区别|哪里不同|哪些不同|哪里变了|改了什么)/, '')
  if (!/^(?:前)?(?:与|和|跟|、)?(?:后)?$/.test(rest) || (query.other && query.other === query.revision)) {
    return { kind, notice: compareHint }
  }
  return query
}
