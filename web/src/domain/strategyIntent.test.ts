import { describe, expect, it } from 'vitest'
import { strategyIntent, strategyOverrides } from './strategyIntent'

const all = ['balanced', 'hot', 'spread']
const keep = { color: 'red', num: 8, choice: 'keep' }
const skip = { ...keep, choice: 'exclude' }
const blue = { color: 'blue', num: 7, choice: 'keep' }

describe('I11 策略意图', () => {
  it.each(['比较三种选号策略', '给我三种方案', '帮我生成三注号码，比较一下', '请推荐３组不同的号码！', '对比多注策略'])(
    '未指定时默认比较均衡、热号和分散 %s', text => {
      expect(strategyIntent(text)).toEqual({ kinds: all, once: [], memory: 'auto' })
    })

  it.each([
    ['按均衡策略选一注', ['balanced']],
    ['按热号策略选一注', ['hot']],
    ['按分散策略选一注', ['spread']],
    ['用分散策略选两组', ['spread', 'spread']],
    ['按热号策略选３注', ['hot', 'hot', 'hot']],
    ['按热号策略来几注', ['hot', 'hot', 'hot']],
    ['按均衡给我一注', ['balanced']],
    ['请给我两注', ['balanced', 'hot']],
    ['比较分散与均衡策略', ['spread', 'balanced']],
    ['按均衡、热号和分散策略各选一注', all],
    ['按三种策略每种生成一组', all],
  ])('按用户指定的顺序与注数选取策略 %s', (text, kinds) => {
    expect(strategyIntent(text as string)).toEqual({ kinds, once: [], memory: 'auto' })
  })

  it('区分自动、显式使用与仅本次忽略，不将授权写入指令', () => {
    expect(strategyIntent('按我的偏好给我三注，比较一下')).toEqual({ kinds: all, once: [], memory: 'use' })
    expect(strategyIntent('忽略偏好，按均衡策略选一注')).toEqual({ kinds: ['balanced'], once: [], memory: 'skip' })
    expect(strategyIntent('这次不要用我的偏好，保留红球 08，给我两注'))
      .toEqual({ kinds: ['balanced', 'hot'], once: [keep], memory: 'skip' })
    expect(strategyIntent('沿用已保存的偏好，比较三种策略')).toMatchObject({ memory: 'use' })
    expect(strategyIntent('按已保存的偏好选两注')).toMatchObject({ memory: 'use', kinds: ['balanced', 'hot'] })
    expect(strategyIntent('沿用只读偏好，仅本次不要08，比较三种选号策略'))
      .toEqual({ kinds: all, once: [skip], memory: 'use' })
  })

  it('一次性覆盖、保留手选和只保留锁定均可独立表达', () => {
    expect(strategyIntent('这次不要红球08，保留蓝球07，按均衡、热号和分散策略各选一注'))
      .toEqual({ kinds: all, once: [skip, blue], memory: 'auto' })
    expect(strategyIntent('保留已选，给我三种方案')).toEqual({ kinds: all, once: [], memory: 'auto', keepPick: true })
    expect(strategyIntent('只保留锁定，按我的偏好选两注，这次不要 08'))
      .toEqual({ kinds: ['balanced', 'hot'], once: [skip], memory: 'use', keepPick: false })
    expect(strategyIntent('忽略手选，按热号和分散策略各来一注')).toMatchObject({ keepPick: false })
  })

  it.each([
    '你可以根据过去10期中奖走势为我生成一期吗', '根据近10期走势选一注并说明理由', '这次想要奇偶均衡，能生成一注吗？',
    '把上一注的蓝球换成 07', '这注为什么选 08', '比较已存方案', '对比已保存的两注', '保留已选并补齐',
    '我喜欢 23', '以后保留蓝球 07', '按我的偏好选一注', '按偏好选号', '这次不要 08', '清空长期偏好', '生日 8 月 16 日',
    '我刚才生成的号码有历史重合吗', '上一注过去 100 期出现过吗', '近十期的红球热号有哪些？',
    '热号', '热号和冷号', '解释上一注的选号策略', '双色球可以买几注？',
    '已存第三注查重', '第一注与第二注查重', '比较第 2 注与第 3 注', '近 30 期红球 08 遗漏几期',
  ])('不改变普通提问、追问、历史查询或记忆管理 %s', text => {
    expect(strategyIntent(text)).toBeUndefined()
  })

  it.each([
    '给我０注', '给我四注', '给我2.5注', '给我30注', '按均衡和热号策略选三注',
    '比较均衡和均衡两种策略', '按均衡和热号策略各选两注', '分散策略生成两注再来一注',
    '按均衡策略给我多种方案', '按分散策略来两注不同策略的号码', '保留红球08，比较三种策略，排除蓝球05、',
    '请按冷号策略选一注', '按热号策略生成一注，只要奇数', '给我两注，和值大于 99',
    '给我三注保留蓝球 09、10', '给我三注，保留 08，排除红球 08', '给我三注，排除蓝球 17',
    '按分散策略选一注，忽略手选并保留已选', '按偏好给我三注，忽略偏好', '按近 10 期的热号策略选一注',
    '按热号策略给我一注，保证中奖', '给我三注并记住 08', '以后用均衡策略选一注', '给我两注，先关闭偏好',
    '生成三注，生日 1999-01-06', '生成三注，验证码123456', '生成三注，看https://example.org',
    '生成三注' + '字'.repeat(256),
  ])('无效或混合请求完整留在本机，不静默丢弃任何条件 %s', text => {
    expect(strategyIntent(text)).toEqual(expect.any(String))
  })
})

describe('设置弹窗的一次性偏好', () => {
  it('不输入时不使用一次性条件，允许多个条件和不同球色同号', () => {
    expect(strategyOverrides(' \n')).toEqual([])
    expect(strategyOverrides('这次不要 08')).toEqual([skip])
    expect(strategyOverrides('保留红球 08、16，排除蓝球 05'))
      .toEqual([keep, { ...keep, num: 16 }, { ...blue, num: 5, choice: 'exclude' }])
    expect(strategyOverrides('仅本次喜欢红球 １６ ０８ 并带上蓝球 ８。'))
      .toEqual([{ ...keep, choice: 'like' }, { ...keep, num: 16, choice: 'like' }, { ...blue, num: 8 }])
  })

  it.each([
    '这次', '请', '红球08', '保留 08、', '保留 8.5', '保留红球 001', '不要蓝球 00',
    '带上红球 34', '保留08、8', '保留 08，排除 08', '保留蓝球 05 和 07',
    '带上01 02 03 04 05 06 07', '排除红球 08，按分散策略选一注', '以后保留08',
    '按我的偏好', '你好', '这次不要 08，记住 07', '这次不要 08，邮箱 a@b.com', '保留 08 <script>',
  ])('拒绝无效条件 %s', text => {
    expect(strategyOverrides(text)).toEqual(expect.any(String))
  })
})
