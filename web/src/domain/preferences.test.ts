import { describe, expect, it } from 'vitest'
import { interpret } from './assistantCommands'
import { createHistory } from './picker'
import { describePreferences, onceText, preferenceIntent, updatePreferences, type Preference } from './preferences'

const red = (num: number, choice: Preference['choice'] = 'keep'): Preference => ({ color: 'red', num, choice })
const blue = (num: number, choice: Preference['choice'] = 'keep'): Preference => ({ color: 'blue', num, choice })

describe('R09 明确区分长期、仅本次与待确认的指令', () => {
  it.each([
    ['以后都带上 08', [red(8)]],
    ['以后都保留 08', [red(8)]],
    ['帮我记住 16', [red(16)]],
    ['以后保留红球 08 和 16', [red(8), red(16)]],
    ['请帮我记住 红球 １６，０８！', [red(8), red(16)]],
    ['记住我喜欢蓝球 05', [blue(5, 'like')]],
    ['以后排除 11、23', [red(11, 'exclude'), red(23, 'exclude')]],
    ['以后都不要蓝球 16', [blue(16, 'exclude')]],
  ] as const)('%s', (input, items) => {
    expect(preferenceIntent(input)).toEqual({ kind: 'save', items })
  })

  it('含糊的喜欢须确认，选择仅本次时仍可交给原选号流程', () => {
    const intent = preferenceIntent('最近挺喜欢 23')
    expect(intent).toEqual({ kind: 'ambiguous', items: [red(23, 'like')] })
    if (intent?.kind !== 'ambiguous') throw Error('缺少确认')
    expect(interpret(onceText(intent.items), createHistory().present)).toMatchObject({
      action: 'complete', draft: { pick: { reds: [23] } },
    })
  })

  it('A09 本次排除只产生选号规则，不修改偏好', () => {
    const intent = preferenceIntent('这次不要 08')
    expect(intent).toEqual({ kind: 'once', text: '排除红球 08' })
    if (intent?.kind !== 'once') throw Error('缺少本次请求')
    expect(interpret(intent.text, createHistory().present)).toMatchObject({
      draft: { pick: { reds: [] }, excluded: { reds: [8] } },
    })
    expect(preferenceIntent('本次保留蓝球 1')).toEqual({ kind: 'once', text: '保留蓝球 01' })
  })

  it('查询、使用、清空和移除互不混用', () => {
    expect(preferenceIntent('你记住了什么？')).toEqual({ kind: 'query' })
    expect(preferenceIntent('查看我的偏好')).toEqual({ kind: 'query' })
    expect(preferenceIntent('按我的偏好')).toEqual({ kind: 'apply' })
    expect(preferenceIntent('清空我的偏好')).toEqual({ kind: 'clear' })
    expect(preferenceIntent('以后别再记住 16')).toEqual({ kind: 'remove', items: [red(16)] })
    expect(preferenceIntent('忘记蓝球 03')).toEqual({ kind: 'remove', items: [blue(3)] })
  })

  it.each(['保留红球 08、16，排除蓝球 05', '喜欢 23', '生日 1998-08-16', '补齐', '分析最近这一段', '比较已存方案'])(
    '留给原选号解释器处理 %s', input => expect(preferenceIntent(input)).toBeNull())

  it.each(['记住我的生日 1998-08-16', '记住 1998-08-16', '记住 0', '以后排除 34', '记住蓝球 17',
    '以后保留 08、08', '记住 8 8', '以后保留 08、', '忘记 16 并加入号码单', '最近挺喜欢 23 并记住',
    '以后 08', '这次 08', '记住 1 2 3 4 5 6 7', '记住蓝球 02 和 03', '以后保留 08，清空偏好'])(
    '不从非法或混合指令中提取部分偏好 %s', input => {
      const intent = preferenceIntent(input)
      expect(intent?.kind).toBe('error')
      expect(JSON.stringify(intent)).not.toContain('1998')
    })
})

describe('按颜色和号码生成待确认的完整偏好表', () => {
  it('可替换和删除同色球，保留异色同号，原值可用于失败恢复或撤销', () => {
    const saved = [red(8), red(16, 'like'), blue(8)]
    expect(updatePreferences(saved, [red(8, 'exclude')])).toEqual([red(8, 'exclude'), red(16, 'like'), blue(8)])
    expect(updatePreferences(saved, [red(16), blue(8)], true)).toEqual([red(8)])
    expect(saved).toEqual([red(8), red(16, 'like'), blue(8)])
  })

  it('拒绝重复、越界和无法满足的保留条件，喜欢不占必选名额', () => {
    const six = Array.from({ length: 6 }, (_, i) => red(i + 1))
    expect(updatePreferences([red(8), red(8)], [])).toMatch(/重复/)
    expect(updatePreferences([], [red(8), red(8, 'exclude')])).toMatch(/重复/)
    expect(updatePreferences([], [blue(17)])).toMatch(/蓝球/)
    expect(updatePreferences([], [red(1.5)])).toMatch(/红球/)
    expect(updatePreferences(six, [red(7)])).toMatch(/最多保留/)
    expect(updatePreferences([blue(8)], [blue(1)])).toMatch(/最多保留/)
    expect(updatePreferences(six, [red(7, 'like')])).toHaveLength(7)
  })

  it('排除后必须还可选六个红球与一个蓝球', () => {
    const allowed = [
      ...Array.from({ length: 27 }, (_, i) => red(i + 1, 'exclude')),
      ...Array.from({ length: 15 }, (_, i) => blue(i + 1, 'exclude')),
    ]
    expect(updatePreferences([], allowed)).toEqual(allowed)
    expect(updatePreferences(allowed, [red(28, 'exclude')])).toMatch(/可选红球/)
    expect(updatePreferences(allowed, [blue(16, 'exclude')])).toMatch(/可选蓝球/)
  })

  it('偏好展示按类别和球色分组，仅本次使用时生成可解析的显式约束', () => {
    const items = [red(16), blue(5, 'exclude'), red(8), red(23, 'like'), blue(8)]
    expect(describePreferences(items)).toBe('保留红球 08、16，保留蓝球 08，喜欢红球 23，排除蓝球 05')
    expect(interpret(onceText(items), createHistory().present)).toMatchObject({
      draft: { pick: { reds: [8, 16, 23], blue: 8 }, excluded: { blues: [5] } },
    })
  })
})
