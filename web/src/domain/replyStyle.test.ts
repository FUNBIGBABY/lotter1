import { describe, expect, it } from 'vitest'
import { replyStyle } from './replyStyle'

describe('one-time reply style', () => {
  it.each([
    ['只给号码', ''], ['只看号码，不用解释。', ''], ['仅返回号码！', ''],
    ['给我一注，只给号码，不需要解释', '给我一注'],
    ['给我一注只给号码', '给我一注'],
    ['请只给我号码，保留红球 08、16，排除蓝球 05。', '保留红球 08、16，排除蓝球 05'],
    ['给我三注，只给号码，每注三奇三偶', '给我三注，每注三奇三偶'],
    ['给我五注\n只给号码', '给我五注'],
  ])('%s', (text, rest) => expect(replyStyle(text)).toEqual({ numbersOnly: true, text: rest }))

  it.each(['不要只给号码', '只要号码 01、02', '不用解释', '不用解释为什么选30？', '请分析过去 10 期！', '不要解释错了'])(
    'preserves the question %s', text => expect(replyStyle(text)).toEqual({ numbersOnly: false, text }))
})
