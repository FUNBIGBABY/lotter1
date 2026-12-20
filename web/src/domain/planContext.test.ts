import { expect, it } from 'vitest'
import type { components } from '../data/api.generated'
import { previewHistory } from '../data/preview'
import { invalidPlan, planProblem, reviewPlan } from './conditionPlan'
import { createHistory } from './picker'

type Rule = components['schemas']['SolveRule']
const rule = (kind: Rule['kind'], values: number[], target = 0, soft = false): Rule => ({ kind, values, target, soft })
const all = previewHistory.map(row => ({ ...row, resultState: 'verified' as const }))
const ctx = { all, history: all.slice(-10), previousCode: all.at(-1)!.code, draft: createHistory().present,
  includeWorkflow: true, includeReview: true }

// Tell the client the response has been reviewed, even when the whole reply
// is wrong. The browser must check it independently against the user's words.
function inspect(text: string, count: number, rules: Rule[], evidence = rules.map(() => text), periods: number | null = null) {
  return reviewPlan(text, {
    request_id: crypto.randomUUID(), status: 'ready', spec: { count, rules }, evidence, periods,
    workflow: { steps: periods ? ['sample', 'frequency', 'solve', 'verify'] : ['solve', 'verify'], need: null },
    review: { complete: true, facts: rules.map((rule, i) => ({ rule, quote: evidence[i] })) },
  }, ctx)
}

it.each(['换个说法', '换句话说', '换个角度'])('普通话语中的换字与编辑号码分开核对 · %s', expression => {
  const text = '来一注，红球三个奇数，' + expression + '，单双一样多'
  expect(planProblem(text)).toBe('')
  for (const edit of ['把蓝球换成12', '刚才那组红球换一个', '修改我之前的号码单']) {
    expect(planProblem(text + '，' + edit)).toBeTruthy()
  }
  expect(planProblem(text + '，请勿联网')).toContain('本机')
})

it.each(['每注蓝球固定06', '蓝球先都定06', '各张的蓝色先用06'])('共同条件改口需要保留原群组未改动的成员 · %s', original => {
  const revision = '第二张改成11'
  const rest = '每张红球排除11'
  const text = '帮我配三张，' + original + '。等等，' + revision + '。' + rest
  const evidence = [original, original + '。等等，' + revision, original, rest]
  const blues = [6, 11, 6].map((n, i) => rule('keep_blue', [n], i + 1))
  const red = rule('avoid_red', [11])
  const valid = [...blues, red]
  expect(planProblem(text)).toBe('')
  expect(inspect(text, 3, valid, evidence)).toMatchObject({ rows: ctx.history })
  // A quotation can include both the general instruction and the exception.
  const broad = [evidence[1], evidence[1], evidence[1], rest]
  expect(inspect(text, 3, valid, broad)).toMatchObject({ rows: ctx.history })
  expect(inspect(text, 3, valid, [revision, evidence[1], original, rest])).toContain(invalidPlan)
  for (const wrong of [
    [...blues.slice(0, 2), red], [blues[0], { ...blues[1], values: [6] }, blues[2], red],
    [rule('keep_blue', [6]), blues[1], red], [blues[0], { ...blues[1], kind: 'keep_red' as const }, blues[2], red],
    [blues[0], { ...blues[1], soft: true }, blues[2], red],
  ]) expect(inspect(text, 3, wrong)).toContain(invalidPlan)
})

it('同题内明确改正列表的一项，既要撤回原值也要保留其余号码', () => {
  const original = '红球保留03和21'
  const correction = '刚才说的21写错了，把它换成25'
  const text = '帮我选一张。' + original + '。' + correction + '，蓝球保留03'
  const blue = rule('keep_blue', [3])
  expect(planProblem(text)).toBe('')
  expect(inspect(text, 1, [rule('keep_red', [3, 25]), blue])).toMatchObject({ rows: ctx.history })
  for (const values of [[3], [25], [3, 21, 25], [3, 21]]) {
    expect(inspect(text, 1, [rule('keep_red', values), blue])).toContain(invalidPlan)
  }
  for (const variant of [text.replace('21写错', '20写错'), text.replace(original, '上次' + original),
    '原方案，' + text, text + '，把蓝球03换成10', text.replace('把它', '把蓝球')]) {
    expect(planProblem(variant)).toBeTruthy()
  }
})

it.each(['', '做四份，'])('连续分批数量加总，下一批换号不撤销上一批 · %s', total => {
  const first = '先选两份蓝球固定07', last = '接下来两份蓝球换成10'
  const text = total + first + '，' + last
  const valid = [7, 7, 10, 10].map((n, i) => rule('keep_blue', [n], i + 1))
  expect(planProblem(text)).toBe('')
  expect(inspect(text, 4, valid, [first, first, text, text])).toMatchObject({ rows: ctx.history })
  expect(inspect(text, 4, valid.slice().reverse().map((r, i) => ({ ...r, target: i + 1 })))).toContain(invalidPlan)
  expect(inspect(text, 4, [rule('keep_blue', [10])])).toContain(invalidPlan)
  expect(planProblem(text + '，合计三份')).toContain('未发送')
})

it.each(['满足不了也可以', '做不到也行', '这条不是硬性要求'])('后置偏好只作用于紧邻条件 · %s', qualifier => {
  const text = '来两注，红球保留19，蓝球排除06，' + qualifier + '。红球不能有连号'
  const valid = [rule('keep_red', [19]), rule('avoid_blue', [6], 0, true), rule('run', [1])]
  expect(inspect(text, 2, valid)).toMatchObject({ rows: ctx.history })
  for (const index of [0, 1, 2]) {
    expect(inspect(text, 2, valid.map((r, i) => i === index ? { ...r, soft: !r.soft } : r))).toContain(invalidPlan)
  }
})

it.each(['顺序随便', '哪注用哪个都行', '哪张放哪个随意'])('明确授权无序分配时保留完整选择池与互异要求 · %s', order => {
  const text = '做两注，蓝球从05和13里选，每个用一次，' + order
  const pool = rule('keep_blue', [5, 13]), different = rule('distinct_blue', [])
  expect(planProblem(text)).toBe('')
  expect(inspect(text, 2, [pool, different])).toMatchObject({ rows: ctx.history })
  for (const wrong of [[pool], [{ ...pool, values: [13] }, different],
    [rule('keep_blue', [5], 1), rule('keep_blue', [13], 2), different]]) {
    expect(inspect(text, 2, wrong)).toContain(invalidPlan)
  }
  for (const bad of ['顺序等我决定', '用在哪注稍后确认', '哪张用哪个我还没想好']) {
    expect(planProblem(text.replace(order, bad))).toContain('未发送')
  }
})

it.each(['也保留这两个号', '也留这两颗红球', '还是要这两个红号'])('同一要求跨句回指可以合并成共同规则 · %s', repeat => {
  const anchor = '头两注红球保留08和23'
  const text = '配三注，' + anchor + '，最后一注' + repeat
  const joint = rule('keep_red', [8, 23])
  const split = [1, 2, 3].map(target => ({ ...joint, target }))
  expect(inspect(text, 3, [joint])).toMatchObject({ rows: ctx.history })
  expect(inspect(text, 3, split, [anchor, anchor, text])).toMatchObject({ rows: ctx.history })
  expect(inspect(text, 3, split.slice(0, 2))).toContain(invalidPlan)
  for (const wrong of [rule('keep_red', [23], 3), rule('avoid_red', [8, 23], 3),
    { ...split[2], soft: true }]) expect(inspect(text, 3, [...split.slice(0, 2), wrong])).toContain(invalidPlan)
})

it('指代只继承号码，保留独立陈述的方向和强度', () => {
  const text = '选三张，第一张蓝号保留12，另两张最好排除这个号'
  const first = rule('keep_blue', [12], 1)
  const tail = [2, 3].map(i => rule('avoid_blue', [12], i, true))
  expect(inspect(text, 3, [first, ...tail])).toMatchObject({ rows: ctx.history })
  for (const wrong of [rule('avoid_blue', [12], 2), rule('keep_blue', [12], 2, true)]) {
    expect(inspect(text, 3, [first, wrong, tail[1]])).toContain(invalidPlan)
  }
})

it('先说偏好再说明适用对象，保留限定的范围', () => {
  const text = '来三份，第一份蓝球用09，最好每份都排除红球09'
  const blue = rule('keep_blue', [9], 1), red = rule('avoid_red', [9], 0, true)
  expect(inspect(text, 3, [blue, red])).toMatchObject({ rows: ctx.history })
  for (const wrong of [{ ...red, soft: false }, { ...red, target: 1 }]) {
    expect(inspect(text, 3, [blue, wrong])).toContain(invalidPlan)
  }
})

it('后置说明可以带相同的注序，不能把偏好扩大到其他注', () => {
  const text = '来两注，第一注红球保留13，第二注红球保留13，第二注做不到也行'
  const a = rule('keep_red', [13], 1), b = rule('keep_red', [13], 2, true)
  expect(inspect(text, 2, [a, b])).toMatchObject({ rows: ctx.history })
  expect(inspect(text, 2, [{ ...a, target: 0 }])).toContain(invalidPlan)
  expect(inspect(text, 2, [{ ...b, target: 0 }])).toContain(invalidPlan)
})

it.each(['这不强求', '这只是偏好', '这个可以放宽', '我也不强求'])('形态条件可由下一句放宽 · %s', after => {
  const text = '给两张，每张红球三奇三偶。' + after + '。蓝球别重复。'
  const shape = rule('odd', [3], 0, true), blue = rule('distinct_blue', [])
  expect(inspect(text, 2, [shape, blue])).toMatchObject({ rows: ctx.history })
  expect(inspect(text, 2, [{ ...shape, soft: false }, blue])).toContain(invalidPlan)
})

it.each(['。', '；'])('已明确回指时使用上一句的号码，未提及的要求不传给后面的注 · %s', end => {
  const text = '来两份，第一份红球保留12' + end + '第二份也保留这个号'
  expect(inspect(text, 2, [rule('keep_red', [12])])).toMatchObject({ rows: ctx.history })
  expect(inspect(text, 2, [rule('keep_red', [12], 1)])).toContain(invalidPlan)
})

it.each(['蓝球先定08，不对，改成11', '蓝球保留08。撤回，换成11',
  '蓝球保留08，蓝球换成11'])('单注同题撤回后只核对当前有效值 · %s', change => {
  const text = '选一注，' + change
  expect(planProblem(text)).toBe('')
  expect(inspect(text, 1, [rule('keep_blue', [11])])).toMatchObject({ rows: ctx.history })
  expect(inspect(text, 1, [rule('keep_blue', [8])])).toContain(invalidPlan)
  expect(planProblem('刚才那一注，' + text)).toContain('改号')
})

it.each(['蓝球02和14各一次，哪注拿哪个都可以', '蓝号从02、14中选，各用一次，具体哪个放哪张无所谓',
  '蓝球一注选02，另一注选14，顺序随便'])('只允许完整且明确授权的自由分配 · %s', allotment => {
  const text = '选两注，' + allotment
  const distinct = rule('distinct_blue', [])
  expect(planProblem(text)).toBe('')
  expect(inspect(text, 2, [rule('keep_blue', [2, 14]), distinct])).toMatchObject({ rows: ctx.history })
  expect(inspect(text, 2, [rule('keep_blue', [2], 1), rule('keep_blue', [14], 2), distinct])).toContain(invalidPlan)
  expect(planProblem(text + '，但位置等我确认')).toContain('未发送')
})

it.each([
  ['三个区比例按2比3比1安排', 'zones', [2, 3, 1], [2, 2, 2]],
  ['三区放一颗，前区给三颗，中区占两颗', 'zones', [3, 2, 1], [1, 3, 2]],
  ['红色的跨度我想看18至24', 'span', [18, 24], [19, 24]],
  ['红色总和最好落在80到110', 'sum', [80, 110], [80, 111]],
  ['挑出来的红球要一半是奇数', 'odd', [3], [4]],
  ['红球里凑足两个大号', 'small', [4], [2]],
  ['请不要出现四连号', 'run', [3], [4]],
  ['六颗红球里要有两颗单数', 'odd', [2], [6]],
  ['6个红球中大号放四个', 'small', [2], [4]],
  ['红球分三个区，依次给三颗、两颗、一颗', 'zones', [3, 2, 1], [1, 2, 3]],
  ['红球三区按顺序分。数量定成2、1、3', 'zones', [2, 1, 3], [1, 2, 3]],
] as const)('即使两边回执一致，也独立核对原句中明确的形态数字 · %s', (text, kind, right, wrong) => {
  const inspectValues = (values: readonly number[]) => inspect('给一份，' + text, 1,
    [rule(kind, [...values], 0, text.includes('最好'))], [text])
  expect(inspectValues(right)).toMatchObject({ rows: ctx.history })
  expect(inspectValues(wrong)).toContain(invalidPlan)
})

it('分别核对红球总量、子集数量、样本期数和出现次数', () => {
  const text = '给一注，这六枚红球至少两枚在最近18期各开过至少四次'
  const check = (values: number[]) => inspect(text, 1, [rule('frequency', values)], [text], 18)
  expect(check([2, 4])).toMatchObject({ rows: all.slice(-18) })
  for (const bad of [[6, 4], [4, 2], [2, 18]]) expect(check(bad)).toContain(invalidPlan)
})

it('具体球号和区间端点不能被当作分区数量', () => {
  const text = '给一注，保留红球01、02、03。再按1到11、12到22、23到33的三区划分。三个区分别为3、2、1'
  const check = (values: number[]) => inspect(text, 1, [rule('keep_red', [1, 2, 3]), rule('zones', values)])
  expect(check([3, 2, 1])).toMatchObject({ rows: ctx.history })
  expect(check([1, 2, 3])).toContain(invalidPlan)
})

it.each(['不对，把08换成13', '等等，红球08改成13', '撤回，将08改为红号13'])('同一次改口给出新旧值，按明确原值替换 · %s', change => {
  const text = '配一注，红球先保留08和15，' + change
  expect(planProblem(text)).toBe('')
  expect(inspect(text, 1, [rule('keep_red', [13, 15])])).toMatchObject({ rows: ctx.history })
  expect(inspect(text, 1, [rule('keep_red', [13])])).toContain(invalidPlan)
  expect(planProblem(text.replace('08和', '12和'))).toContain('改号')
  expect(planProblem('上次的方案，' + text)).toContain('改号')
})

it.each(['放在哪注都可以', '落在哪一张都行', '哪张都行'])('候选值来自本句时，分配许可不必再重述球号 · %s', order => {
  const text = '给我两张，蓝球用02、07各用一次，' + order
  expect(planProblem(text)).toBe('')
  expect(inspect(text, 2, [rule('keep_blue', [2, 7]), rule('distinct_blue', [])])).toMatchObject({ rows: ctx.history })
  expect(planProblem(text.replace(order, '放在哪张等我确认'))).toContain('未发送')
})

it('回到前面的组改一注时，保留其余原值与中间组省略的球色', () => {
  const a = '前两张蓝球固定10', b = '后两张都用13', change = '第一张换成02'
  const text = '选四张，' + a + '，' + b + '，等一下，' + change
  const valid = [2, 10, 13, 13].map((v, i) => rule('keep_blue', [v], i + 1))
  const other = a + '，' + b
  expect(inspect(text, 4, valid, [text, a, other, other])).toMatchObject({ rows: ctx.history })
  expect(inspect(text, 4, [{ ...valid[0], values: [10] }, ...valid.slice(1)])).toContain(invalidPlan)
  expect(inspect(text, 4, [...valid.slice(0, 2), rule('keep_red', [13], 3), valid[3]])).toContain(invalidPlan)
})

it.each(['也想留这两个', '也要保留这两颗红球', '还得带这两个号'])('回指前的语气不改变目标和球色 · %s', rest => {
  const text = '来两张，第一张红号保留11和22。第二张' + rest
  expect(inspect(text, 2, [rule('keep_red', [11, 22])])).toMatchObject({ rows: ctx.history })
  expect(inspect(text, 2, [rule('keep_red', [11, 22], 1)])).toContain(invalidPlan)
})
