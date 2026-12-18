import type { Draw } from './draw'
import type { Reference } from './assistantFollow'
import { live } from '../trialModes'

export const agentTextLimit = 2000

// Keep these checks aligned with the server's plain-text boundary. The user
// still reviews the exact, unnormalized question before each submission.
const privateData = /@|密码|口令|验证码|身份证|密钥|银行卡|手机号|邮箱|生日|出生日期|(?:sk[-_]|bearer\s+)[a-z0-9_.-]{8,}|api[ _-]?key|password|1[3-9]\d[ -]?\d{4}[ -]?\d{4}|\d{11,}|(?:19|20)\d\d[-./年]\d{1,2}[-./月]\d{1,2}/i
const link = /https?[:/]|www\.|:\/\/|<[^>]*>|\]\s*\(|javascript:|data:text\//i

export function textProblem(text: string, limit = live ? agentTextLimit : 256) {
  if (typeof text !== 'string' || !text.trim() || [...text].length > limit) return '请检查输入长度。'
  const normalized = text.normalize('NFKC')
  if (privateData.test(normalized)) return '请移除个人信息、密码或密钥后再提问。'
  if (link.test(normalized) || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(normalized.replaceAll('\n', ''))) {
    return '请仅输入纯文本，不要包含链接或特殊控制字符。'
  }
  return ''
}

export function periodCount(value: string) {
  if (/^\d+$/.test(value)) return Number(value)
  const digits = '零一二三四五六七八九'
  if (value === '一百' || value === '百') return 100
  if (value === '两') return 2
  if (value.length === 1 && digits.includes(value)) return digits.indexOf(value)
  const match = /^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/.exec(value)
  return match ? digits.indexOf(match[1] || '一') * 10 + digits.indexOf(match[2] || '零') : NaN
}

// Only a number in a sample position is a window. Leave seven-digit issue
// codes and requests such as “帮我生成一期” for their own handlers.
export const livePeriodPattern = /(?:^|[,。!?;]|近|过去|过往|最新|最后|这|前|上|换成|改用|换到|改成|根据|基于|参考|分析|解读|结合|看看?|看一下|用|按照?|统计)的?\s*(?!\d{7}\s*期)([+负.\d零一二三四五六七八九十百千两-]+)\s*期/g

// The preview, request bounds and locally checked statistics must all refer
// to the same verified draws. Never silently shorten an explicit window.
export function questionHistory(question: string, history: readonly Draw[], reference?: Reference): readonly Draw[] | string {
  const problem = textProblem(question)
  if (problem) return problem
  const verified = history.filter(row => row.resultState === 'verified')
  if (!verified.length) return '所选范围暂无已核实的开奖，请调整范围。'
  const windows = question.normalize('NFKC').matchAll(/(?:近|过去|最新|最后|这|前)(?:的)?\s*(\d+|[一二三四五六七八九十百两零]+)\s*期/g)
  const sizes = new Set(Array.from(windows, match => periodCount(match[1])))
  if (!sizes.size) {
    if (!reference) return history
    const start = history.findIndex(row => row.code === reference.from_issue)
    const end = history.findIndex(row => row.code === reference.to_issue)
    if (start < 0 || end < start) return '当前范围不包含引用的期次，请扩大走势范围，或明确指定近几期。'
    const original = history.slice(start, end + 1)
    if (!original.some(row => row.resultState === 'verified')) return '引用范围暂无已核实的开奖，请调整范围。'
    return original
  }
  const [count] = sizes
  if (sizes.size !== 1 || !Number.isInteger(count) || count < 1) return '请指定一个范围，例如「近 10 期」。'
  if (count > verified.length) return '当前范围只有 ' + verified.length + ' 期已核实开奖，请调整期数或扩大走势范围。'
  return verified.slice(-count)
}
