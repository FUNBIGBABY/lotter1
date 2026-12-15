import { expect, it } from 'vitest'
import { constraints, interpret } from './assistantCommands'
import { questionHistory, textProblem } from './assistantQuestion'
import type { Draw } from './draw'
import { createHistory } from './picker'
import { preferenceIntent } from './preferences'

const history: Draw[] = Array.from({ length: 15 }, (_, i) => ({
  code: String(2026127 + i), date: '2026-11-20', previousCode: null,
  resultState: i === 14 ? 'pending' : i === 9 ? 'review' : 'verified',
  reds: [1, 2, 3, 4, 5, 6], blue: 7,
}))
const verified = history.filter(row => row.resultState === 'verified')
const question = '你可以根据过去10期中奖走势为我生成一期吗'
const draft = {
  ...createHistory({ reds: [2, 8], blue: null }).present,
  locked: { reds: [2], blue: null }, excluded: { reds: [5], blues: [6] },
}

it.each([question, '请帮我分析最近 １０ 期的红球？', '怎么理解近十期的频次？'])('I08 预览原文，取可见范围最近十期已核实开奖 %s', text => {
  expect(typeof interpret(text, draft)).toBe('string')
  const result = interpret('  ' + text + '  ', draft, true)
  expect(result).toEqual({ action: 'ask', label: text, draft })
  if (typeof result === 'string') throw Error(result)
  expect(constraints(result)).toBe('保留红球 02。排除红球 05，蓝球 06')
  expect(questionHistory(result.label, history)).toEqual(verified.slice(-10))
})

it('不指定期数时使用当前范围，范围不足或含糊时先调整', () => {
  expect(questionHistory('怎么理解次数分布？', history)).toEqual(history)
  expect(questionHistory('比较近两期', history)).toEqual(verified.slice(-2))
  expect(questionHistory('最近的十三期', history)).toEqual(verified)
  expect(questionHistory('分析过去14期', history)).toContain('只有 13 期')
  expect(questionHistory('近一百期', history)).toContain('只有 13 期')
  expect(questionHistory('近10期对比近5期', history)).toContain('一个范围')
  expect(questionHistory('近0期', history)).toContain('一个范围')
  expect(questionHistory(question, history.slice(-1))).toContain('暂无已核实')
})

it('启用自由提问时本地指令、生日和选号冲突仍由原规则处理', () => {
  for (const text of ['生日 2000-01-06', '生日在哪天？', '保留红球 05', '保留蓝球 20', '比较已存方案', '分析当前走势']) {
    expect(interpret(text, draft, true)).toEqual(interpret(text, draft))
  }
})

it('口语化提问不误作偏好写入，明确的记忆操作仍在本机处理', () => {
  for (const text of ['这次想要奇偶均衡，能生成一注吗？', '我喜欢连号，可以怎么选？']) {
    expect(preferenceIntent(text, true)).toBeNull()
    expect(interpret(text, draft, true)).toMatchObject({ action: 'ask' })
  }
  for (const text of ['这次不要蓝球 08', '记住 08', '我喜欢 08', '我喜欢 08，请记住']) {
    expect(preferenceIntent(text, true)).toEqual(preferenceIntent(text))
  }
})

it.each(['', '问'.repeat(257), '我的密码', 'a＠b.cc', '138 0101 9876', 'SK-abcdefgh',
  '输入验证码', '1988-12-31', 'https://example.com', '<img>', '可见\u202e隐藏'])('不预览疑似隐私、链接或非法输入 %#', value => {
  expect(textProblem(value)).toBeTruthy()
  expect(typeof questionHistory(value, history)).toBe('string')
})

it('仅筛查输入，不替换问句中的全角数字、标点或换行', () => {
  const text = '分析红球０９\n再推荐一注？'
  expect(textProblem(text)).toBe('')
  expect(interpret(text, draft, true)).toMatchObject({ label: text })
})
