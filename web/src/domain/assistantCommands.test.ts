import { describe, expect, it } from 'vitest'
import { compareTickets, constraints, interpret, needsChange } from './assistantCommands'
import { createHistory } from './picker'

const draft = {
  ...createHistory({ reds: [2, 8], blue: null }).present,
  locked: { reds: [2], blue: null },
  excluded: { reds: [5], blues: [6] },
}

describe('本机助手只把明确的请求转换为本次规则', () => {
  it.each([
    ['请帮我补齐', 'complete'], ['保留这两个球', 'complete'], ['保留已选并补齐', 'complete'],
    ['换一注', 'suggest'], ['另选一组', 'suggest'], ['分析最近这一段', 'analyze'],
    ['分析当前走势', 'analyze'], ['比较已存方案', 'compare'],
  ])('%s', (text, action) => {
    expect(interpret(text, draft)).toEqual({ action, draft, label: text.replace('请帮我', '') })
  })

  it('合并已选、锁定与排除，红蓝同号分开，不更改草稿', () => {
    const result = interpret('保留红球 ０８、１６，保留蓝球 08，排除红球 12，排除蓝球 05', draft)
    if (typeof result === 'string') throw Error(result)
    expect(result.draft.pick).toEqual({ reds: [2, 8, 16], blue: 8 })
    expect(result.draft.locked).toEqual(draft.locked)
    expect(result.draft.excluded).toEqual({ reds: [5, 12], blues: [5, 6] })
    expect(draft.pick).toEqual({ reds: [2, 8], blue: null })
    expect(constraints(result)).toBe('保留红球 02、08、16，蓝球 08。排除红球 05、12，蓝球 05、06')
    expect(constraints({ ...result, action: 'suggest' })).toBe('保留红球 02。排除红球 05、12，蓝球 05、06')
  })

  it.each(['保留红球 05', '排除 02', '保留蓝球 06', '排除蓝球 17', '保留 00',
    '保留 03、04、07、10、11', '保留蓝球 08 09', '生日 1998-02-29', '生日 13月1日',
    '分析近200期', '保留 34', '选号并保存', '记住我的生日', '保留 09，创建账户', ''])('拒绝 %s', text => {
    expect(typeof interpret(text, draft)).toBe('string')
  })

  it('生日提取只返回去重的月日数字和待确认指令，不保留原文', () => {
    const result = interpret('我的生日是2000年2月29日', draft)
    expect(result).toMatchObject({ birthday: '02、29', label: '保留红球 02、29' })
    expect(JSON.stringify(result)).not.toContain('2000')
    expect(interpret('生日 8月8日', draft)).toMatchObject({ birthday: '08' })
  })

  it('完整组合不发起无意义的补齐请求，仍可另选和分析', () => {
    const full = createHistory({ reds: [1, 2, 3, 4, 5, 6], blue: 7 }).present
    expect(needsChange({ action: 'complete', draft: full, label: '' })).toContain('已选齐')
    expect(needsChange({ action: 'suggest', draft: full, label: '' })).toBe('')
    expect(needsChange({ action: 'suggest', draft: { ...full, locked: full.pick }, label: '' })).toContain('全部锁定')
  })
})

it('按同色计算已存方案的覆盖与重合，精确指出重复号码', () => {
  const first = { reds: [1, 2, 3, 4, 5, 6], blue: 7 }
  const second = { reds: [1, 8, 9, 10, 11, 12], blue: 2 }
  expect(compareTickets([])).toContain('至少两注')
  expect(compareTickets([], first)).toContain('还没有')
  expect(compareTickets([first, second])).toContain('覆盖 11 个红球、2 个蓝球。每注都有红球 01')
  expect(compareTickets([first, second], second)).toContain('第 02 注完全相同')
  expect(compareTickets([first], second)).toContain('相同红球 01，蓝球不同')
})
