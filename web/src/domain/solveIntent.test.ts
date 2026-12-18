import { expect, it } from 'vitest'
import { previewHistory } from '../data/preview'
import { liveQuestionRows } from './liveAnalysis'
import { solutionOutcomes } from './solveCheck'
import { localSolveOnly, solveIntent, solveSampleText, type SolveSpec } from './solveIntent'

it('只在用户限定本机时隐藏解读选项，排除号码不影响判断', () => {
  for (const prefix of ['别用 AI', '不要让 DeepSeek', '不用ＡＩ', '本机', '无需调用AI']) {
    const text = prefix + '，给我两注，蓝球都不同'
    expect(localSolveOnly(text)).toBe(true)
    expect(solveIntent(text)).toMatchObject({ count: 2 })
  }
  expect(localSolveOnly('给我三注，每注不要3连号，第二注不要蓝球08')).toBe(false)
})

type Rule = SolveSpec['rules'][number]
const rule = (kind: Rule['kind'], values: number[] = [], target = 0, soft = false): Rule => ({ kind, values, target, soft })

it.each([
  '根据近50期帮我选一注，红球要三个小号三个大号，小号是01到16，大号是17到33，蓝球选奇数。',
  '给我一注，大号指17至33，小号指1至16，大小比1:1，蓝球选单',
])('只接受与本机统计一致的大小号区间 %s', text => {
  expect(solveIntent(text)).toEqual({ count: 1, rules: [rule('small', [3]), rule('blue_odd', [1])] })
})

it.each([
  ['给我两注，一注红球都小于17，另一注红球都比16大。别两注长得一模一样。', [rule('small', [6], 1), rule('small', [0], 2)]],
  ['请来2组：1组红球都大于十六，另外1组红球都比十七小。', [rule('small', [0], 1), rule('small', [6], 2)]],
  ['我想要两注，头一注留红球06和18，第二注蓝球固定12。', [rule('keep_red', [6, 18], 1), rule('keep_blue', [12], 2)]],
  ['选两注，首注留下红球08，第二注别带蓝球12', [rule('keep_red', [8], 1), rule('avoid_blue', [12], 2)]],
  ['两注，第一注蓝球12，第二注蓝球05，任意两注红球别有重号', [
    rule('keep_blue', [12], 1), rule('keep_blue', [5], 2), rule('overlap', [0]),
  ]],
] as const)('两注中的位置与总注数分开 %s', (text, rules) => {
  expect(solveIntent(text)).toEqual({ count: 2, rules })
})

it('两个蓝球各用一次时保留两种排列，红球重号约束按整组验证', () => {
  const spec = solveIntent('帮我配两注，蓝球一个用05一个用12，红球别有重号。')
  expect(spec).toEqual({ count: 2, rules: [rule('keep_blue', [5, 12]), rule('distinct_blue'), rule('overlap', [0])] })
  if (!spec || typeof spec === 'string') throw new Error('未识别整组要求')
  const outcomes = (blue: number, other: number, first = 7) => solutionOutcomes(spec, [
    { reds: [1, 2, 3, 4, 5, 6], blue }, { reds: [first, 8, 9, 10, 11, 12], blue: other },
  ], null, { sample_size: 1, red_counts: [], blue_counts: [] })
  expect(outcomes(5, 12)).toEqual([true, true, true])
  expect(outcomes(12, 5)).toEqual([true, true, true])
  expect(outcomes(5, 5)).toEqual([true, false, true])
  expect(outcomes(5, 13)).toEqual([false, true, true])
  expect(outcomes(5, 12, 1)).toEqual([true, true, false])
})

it('分配蓝球不能覆盖后续针对指定注的冲突条件', () => {
  expect(solveIntent('选两注，蓝球一个取03，另一个取08，第一注固定蓝球16')).toEqual({
    count: 2, rules: [rule('keep_blue', [3, 8]), rule('distinct_blue'), rule('keep_blue', [16], 1)],
  })
})

it('连号上限不能代替希望有一对连号的要求', () => {
  expect(solveIntent('我就想买一注，和值在90到100之间，最好带一对连号，蓝球要双数。')).toContain('无法指定')
  expect(solveIntent('我就想买一注，和值在90到100之间，蓝球要双数。')).toEqual({
    count: 1, rules: [rule('sum', [90, 100]), rule('blue_odd', [0])],
  })
})

it.each([
  '来一注，小号是1到17，大号是18到33，三小三大', '给我两注，小号是1到16，蓝球不同',
  '给我两注，尽量小号是1到16，三小三大', '给我两注，一注偏小，一注偏大。两注的蓝球不能相同。',
  '给我三注，一注红球都小于17，另一注红球都比16大', '给我两注，一注红球都小于18，另一注全大',
  '给我一注，红球别有重号', '来两注，参考上期，蓝球一个用05一个用12，红球别有重号',
  '给我三注，蓝球一个用05一个用12', '给我两注，蓝球一个用05一个用17',
  '给我两注，第一注蓝球一个用05一个用12', '给我两注，蓝球一个用05一个用05',
  '给我两注，蓝球尽量一个用05一个用12', '给我两注，不要蓝球一个用05一个用12',
  '选两注，头一注留08，第二注保留红球16', '给我两注，首注别留红球01',
])('未指定边界或条件不能完整表达时先澄清 %s', text => {
  expect(solveIntent(text)).toEqual(expect.any(String))
})

it.each([
  ['蓝球不要08和红球01', [rule('avoid_blue', [8]), rule('avoid_red', [1])]],
  ['不要蓝球08和红球01', [rule('avoid_blue', [8]), rule('avoid_red', [1])]],
  ['红球排除01、16及蓝球08', [rule('avoid_red', [1, 16]), rule('avoid_blue', [8])]],
  ['避开红01与蓝08、红12', [rule('avoid_red', [1]), rule('avoid_blue', [8]), rule('avoid_red', [12])]],
  ['蓝球尽量不选08以及红球01', [rule('avoid_blue', [8], 0, true), rule('avoid_red', [1], 0, true)]],
  ['蓝球不要08和保留红球01', [rule('avoid_blue', [8]), rule('keep_red', [1])]],
  ['蓝球不要08，红球01必须有', [rule('avoid_blue', [8]), rule('keep_red', [1])]],
] as const)('两种球色共用否定时不可把后半句变成必选 %s', (phrase, rules) => {
  expect(solveIntent('帮我选一注，三奇三偶，' + phrase)).toEqual({ count: 1, rules: [rule('odd', [3]), ...rules] })
})

it('分句或缺少连接词时先确认第二种球色的动作', () => {
  for (const clause of ['蓝球不要08，红球01', '蓝球不要08红球01', '排除红球01，蓝球08']) {
    expect(solveIntent('帮我选一注，三奇三偶，' + clause)).toContain('保留还是排除')
  }
})

it.each([
  ['本机给我一注，全大，蓝球单', [rule('small', [0]), rule('blue_odd', [1])]],
  ['本机来一注，全小', [rule('small', [6])]],
  ['不发给DeepSeek，来一注，蓝球双', [rule('blue_odd', [0])]],
  ['本机选一注，蓝球单', [rule('blue_odd', [1])]],
] as const)('单独的大小、蓝球单双条件也进入求解 %s', (text, rules) => {
  expect(localSolveOnly(text)).toBe(true)
  expect(solveIntent(text)).toEqual({ count: 1, rules })
})

it('并列保留红蓝球时尽量同时作用于两种球色', () => {
  expect(solveIntent('给我两注，蓝球不同，尽量带红球08和蓝球09')).toEqual({
    count: 2,
    rules: [rule('distinct_blue'), rule('keep_red', [8], 0, true), rule('keep_blue', [9], 0, true)],
  })
})

it('口语一百二要澄清，明确写出一百零二和一百二十时按原意解析', () => {
  expect(solveIntent('给我一注，和值在九十到一百二之间')).toContain('一百零二')
  for (const [word, n] of [['一百零二', 102], ['一百二十', 120]] as const) {
    expect(solveIntent('给我一注，和值在九十到' + word + '之间')).toEqual({
      count: 1, rules: [rule('sum', [90, n])],
    })
  }
})

const five = [
  rule('odd', [3]), rule('sum', [95, 105]), rule('overlap', [2]), rule('distinct_blue'),
]
it.each([
  '给我五注，每注三奇三偶，和值95到105，任意两注最多重复两个红球，蓝球全部不同',
  '让DeepSeek给我五注，每注三奇三偶，和值95到105，任意两注最多重复两个红球，蓝球全部不同',
  '五注三奇三偶，和值 95 到 105，两两最多重两红，蓝球不同',
  '给我 5 注，每注三奇三偶，和值 95 到 105，每两注最多重两个红球，蓝球不同。',
  '用本机生成５注，每一注奇偶比３：３、和值九十五到一百零五，红球两两最多重复两个，蓝球互异',
  '不要调用 AI，帮我选5注，每注3奇3偶，和值95-105，两两红球重合不超过2个，蓝球不重复。',
])('共用条件和整组关系分开 %s', text => {
  expect(solveIntent(text)).toEqual({ count: 5, rules: five })
})

it('上期只用于同色排除，重复指定同一窗口时仍使用完整 20 期', () => {
  const text = '参考近 20 期，避开上期，给我三注。每注三奇三偶，和值 95 到 105，至少一个红球近 20 期开过 5 次或更多。蓝球都不同。说说思路。'
  const rows = previewHistory.map(r => ({ ...r, resultState: 'verified' as const }))
  expect(solveIntent(text)).toEqual({ count: 3, rules: [
    rule('avoid_previous'), ...five.slice(0, 2), rule('frequency', [1, 5]), rule('distinct_blue'),
  ] })
  expect(liveQuestionRows(solveSampleText(text), rows.slice(-10), rows, undefined, true)).toEqual(rows.slice(-20))
  const mixed = text.replace('近 20 期', '近 10 期')
  expect(liveQuestionRows(solveSampleText(mixed), rows.slice(-10), rows, undefined, true)).toEqual(expect.any(String))
})

it('每注和指定注分别编码，软要求不改变后续条件', () => {
  const text = '给我三注，每注三奇三偶，第一注保留红球08、16，第二注不要蓝球08，第三注尽量和值95至105，每注不要3连号，蓝球尽量不同'
  expect(solveIntent(text)).toEqual({ count: 3, rules: [
    rule('odd', [3]), rule('keep_red', [8, 16], 1), rule('avoid_blue', [8], 2), rule('sum', [95, 105], 3, true),
    rule('run', [2]), rule('distinct_blue', [], 0, true),
  ] })
})

it.each([
  ['参考近20期给我一注，红球里不要有连起来的，蓝球要奇数。', [rule('run', [1]), rule('blue_odd', [1])]],
  ['要红球都是偶数，还要三奇三偶，给我一注。', [rule('odd', [0]), rule('odd', [3])]],
  ['近20期帮我挑一注，别有连号', [rule('run', [1])]],
  ['请根据最近20期中奖球，帮我预测一注，和值95-105，不要连续号码，顺便说说思路', [rule('sum', [95, 105]), rule('run', [1])]],
  ['我想要一注红球三区各取两个、蓝球取偶数，给我看看搭配思路。', [rule('zones', [2, 2, 2]), rule('blue_odd', [0])]],
  ['帮我选一注，让红球有3个奇数3个偶数，和值95到105，别有连号。', [...five.slice(0, 2), rule('run', [1])]],
  ['生成一注，红球全是奇数，蓝球一定是16', [rule('odd', [6]), rule('keep_blue', [16])]],
  ['选一注，奇偶比1:2，大小比2:1，三区比1:1:1，跨度20-26', [
    rule('odd', [2]), rule('small', [2]), rule('zones', [2, 2, 2]), rule('span', [20, 26]),
  ]],
  ['给我一注，两小四大，和值100，蓝球03或05', [rule('small', [2]), rule('sum', [100, 100]), rule('keep_blue', [3, 5])]],
  ['推荐一注，跨度18到24，保留红球08 16，蓝球排除03、05', [rule('span', [18, 24]), rule('keep_red', [8, 16]), rule('avoid_blue', [3, 5])]],
  ['生成一注，不要连续三个，最好不要连号', [rule('run', [2]), rule('run', [1], 0, true)]],
  ['生成一注，至少两个红球在最近20期内出现至少3次', [rule('frequency', [2, 3])]],
  ['生成一注，近30期内开出5次以上的红球至少有两个', [rule('frequency', [2, 5])]],
  ['来一注，和值不低于90，和值不超过105，跨度至少20，跨度最多28', [
    rule('sum', [90, 183]), rule('sum', [21, 105]), rule('span', [20, 32]), rule('span', [5, 28]),
  ]],
  ['给我一注，红球不要3连号，排除红球08和蓝球09', [rule('run', [2]), rule('avoid_red', [8]), rule('avoid_blue', [9])]],
  ['给我一注，奇偶各3个，大小各三个，最多2连号', [rule('odd', [3]), rule('small', [3]), rule('run', [2])]],
] as const)('单注形态和号码约束 %s', (text, rules) => {
  expect(solveIntent(text)).toEqual({ count: 1, rules })
})

it.each([
  ['麻烦选五注，每注三奇三偶，红球和值在95到105之间，蓝球不能重复，任意两注最多重两个红球。顺带讲讲搭配。',
    5, [...five.slice(0, 2), rule('distinct_blue'), rule('overlap', [2])]],
  ['给我两注，不要3连号', 2, [rule('run', [2])]],
  ['给我两注，红球别有重号，蓝球一个用03一个用13', 2,
    [rule('overlap', [0]), rule('keep_blue', [3, 13]), rule('distinct_blue')]],
  ['生成三注，红球不要重复，蓝球也不要重复', 3, [rule('overlap', [0]), rule('distinct_blue')]],
  ['避开上期来两注', 2, [rule('avoid_previous')]],
  ['给我三注，避开上一期，蓝球不能相同', 3, [rule('avoid_previous'), rule('distinct_blue')]],
  ['三注各带08、16、21，红球两两最多重复两个', 3, [rule('keep_red', [8, 16, 21]), rule('overlap', [2])]],
  ['选4注，要求任意两注之间最多有两个相同红球，但是蓝球尽量都不一样', 4, [rule('overlap', [2]), rule('distinct_blue', [], 0, true)]],
  ['生成三注，第一注不要3连号，第二注尽量不要连号，每注都要3奇3偶', 3, [
    rule('run', [2], 1), rule('run', [1], 2, true), rule('odd', [3]),
  ]],
  ['给我3注，第一注蓝球03，第二注蓝球05，第三注蓝球07', 3, [
    rule('keep_blue', [3], 1), rule('keep_blue', [5], 2), rule('keep_blue', [7], 3),
  ]],
] as const)('不擅自加互异、重叠或排除条件 %s', (text, count, rules) => {
  expect(solveIntent(text)).toEqual({ count, rules })
})

it.each([
  '给我三注，第四注红球08', '第三注不要08', '给我三注，第三注不要08', '给我五注，第一注红球34', '给我2注，第二注蓝球17',
  '生成两注，和值105到95', '给我三注，三奇四偶', '给我三注，奇偶比4比3', '选1注，三区各3个',
  '给我两注，不要三奇三偶', '给我四注，三奇三偶，和值不要大于110', '给我一注，三奇三偶，保留08',
  '生成一注，跨度25，蓝球03、05', '让我选2注，三奇三偶，全组一共带红球09', '给我两注，三奇三偶，再加点别的要求',
  '给我一注，蓝球互异', '给我三注，唯一要求是和值100左右', '给我六注，三奇三偶', '给我2到3注，和值95-105',
  '给我一注或两注，三奇三偶', '给我三注，至少一个红球出现2次', '给我两注，不要避开上期',
  '给我一注，三奇三偶，https://example.com', '给我两注，三奇三偶，邮箱 abc@example.org',
  '给我两注，避开上期的红球', '两注，第一注红球08，第二注', '两注，第一注蓝球不同',
  '给我两注，红球不要和上期重复', '给我三注，蓝球排除上期',
  '三注，每两注最多重复两个', '一注，三奇三偶，1234567', '两注，第一注第二注三奇三偶',
])('未识别、越界或含糊条件必须先澄清 %s', text => {
  expect(solveIntent(text)).toEqual(expect.any(String))
})

it.each([
  '近20期有没有连号？', '分析近30期红球奇偶比', '我刚才第三注的和值是多少？', '第二注改成三奇三偶',
  '把上一注的蓝球改成03', '为什么选了红球08？', '给我一注，避开上期', '推荐3注', '帮我随机生成一注',
  '参考近20期，保留红球08，排除蓝球07，给我三注', '我想守号，给我来两组，每一组必须有红球08和16，蓝球固定03。',
  '近10期帮我预测最有可能的一注球', '按我的偏好生成三注', '给我三注尽可能分散些',
  '给我三组不同的号码', '帮我选3注不同的号码',
])('不接管普通选号、回看、编辑和查数 %s', text => {
  expect(solveIntent(text)).toBeUndefined()
})

it('偏大或偏小需要写明个数，不能把分注条件误读为新的注数', () => {
  expect(solveIntent('请给我两注，一注偏小，一注偏大。两注的蓝球不能相同。')).toContain('大小个数')
})
