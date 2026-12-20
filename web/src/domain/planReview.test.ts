import { expect, it } from 'vitest'
import type { components } from '../data/api.generated'
import { previewHistory } from '../data/preview'
import { invalidPlan, planProblem, reviewPlan } from './conditionPlan'
import { createHistory } from './picker'
import { solveIntent } from './solveIntent'

type Api = components['schemas']
type Rule = Api['SolveRule']
type Reply = Api['PlanReply']
type Review = Api['PlanReview']
const all = previewHistory.map(row => ({ ...row, resultState: 'verified' as const }))
const ctx = { all, history: all.slice(-10), previousCode: all.at(-1)!.code, draft: createHistory().present,
  includeWorkflow: true, includeReview: true }
const rule = (kind: Rule['kind'], values: number[], target = 0, soft = false): Rule => ({ kind, values, target, soft })
const first = '红色那边我中意08和12', second = '蓝色别像双胞胎'
const message = '给我两份，' + first + '，' + second
const red = rule('keep_red', [8, 12]), blue = rule('distinct_blue', [])
const facts = [{ rule: red, quote: first }, { rule: blue, quote: second }]
const review: Review = { facts, complete: true }
const ready: Reply = { request_id: crypto.randomUUID(), status: 'ready', periods: null, evidence: [first, second],
  spec: { count: 2, rules: [red, blue] }, workflow: { steps: ['solve', 'verify'], need: null }, review }
const check = (change: Partial<Reply>) => reviewPlan(message, { ...ready, ...change }, ctx)

it('只有明确请求两项核对时才接受新格式，澄清不得附带条件', () => {
  const { review: _review, ...prior } = ready
  expect(reviewPlan(message, prior, ctx)).toBe(invalidPlan)
  expect(reviewPlan(message, ready, { ...ctx, includeWorkflow: false })).toBe(invalidPlan)
  expect(reviewPlan(message, ready, { ...ctx, includeReview: false })).toBe(invalidPlan)
  expect(reviewPlan(message, prior, { ...ctx, includeReview: false })).toMatchObject({ rows: ctx.history })
  for (const status of ['clarify', 'unsupported'] as const) {
    const change: Partial<Reply> = { status, spec: null, evidence: [], workflow: { steps: [], need: 'ball' } }
    expect(check(change)).toContain(invalidPlan)
    expect(check({ ...change, review: null })).toContain('保留还是排除')
  }
  expect(check({ requests: 2, repair_reason: 'scope' })).toBe(invalidPlan)
  const fixed = reviewPlan(message, { ...ready, requests: 2, repair_reason: 'scope' }, ctx, true)
  expect(fixed).toMatchObject({ focus: [false, false], instruction: { solve: { interpretation: { corrected: 'scope' } } } })
  expect(JSON.stringify(fixed)).not.toContain('"review"')
})

it('原话证据的字段、数量、规则和引用逐个校验，缺失与空清单分开处理', () => {
  const fact = facts[0]
  const invalid = [null, undefined, {}, [], { ...review, label: '伪造' }, { ...review, complete: 1 },
    { ...review, facts: [] }, { ...review, facts: Array(41).fill(fact) }, { facts }, { ...review, facts: null },
    ...[null, {}, { ...fact, unwanted: true }, ...[null, 1, '', ' ', '伪造', first + '。'].map(quote => ({ ...fact, quote })),
      ...[null, {}, { ...red, label: '伪造' }, { ...red, kind: 'unknown' }, { ...red, soft: 0 },
        { ...red, values: [34] }, { ...red, target: 3 }, { ...blue, target: 1 }].map(rule => ({ ...fact, rule }))]
      .map(item => ({ complete: false, facts: [item] }))]
  for (const bad of invalid) {
    const result = check({ review: bad as Review })
    expect(result).toContain(invalidPlan)
    expect(result).not.toContain('伪造')
  }
  const quote = '长'.repeat(161)
  expect(reviewPlan(message + '，' + quote, { ...ready, review: { complete: false, facts: [{ ...fact, quote }] } }, ctx))
    .toContain(invalidPlan)
  expect(check({ review: { complete: false, facts: [] } })).toMatchObject({ focus: [true, true] })
})

it('同一要求可拆合、换序或逐注列出，重点核对只标未获完整依据的行', () => {
  const split = [blue, rule('keep_red', [8], 1), rule('keep_red', [12], 1), rule('keep_red', [12, 8], 2)]
  const evidence = [second, message, '08和12', first]
  const result = check({ spec: { count: 2, rules: split }, evidence })
  expect(result).toMatchObject({ focus: [false, false, false, false] })
  if (typeof result === 'string') throw Error(result)
  expect(JSON.stringify(result.instruction)).not.toContain('"focus"')
  expect(result.instruction.solve?.interpretation).toEqual({ evidence, periods: null, steps: ['solve', 'verify'] })
  const partial = { complete: false, facts: [{ rule: rule('keep_red', [8]), quote: first }, facts[1]] }
  expect(check({ review: partial })).toMatchObject({ focus: [true, false] })
  expect(check({ review: partial, spec: { count: 2, rules: split }, evidence })).toMatchObject({ focus: [false, false, true, true] })
  expect(check({ review: { ...partial, complete: true } })).toContain('多出了')
  const perTicket = { complete: false, facts: [{ rule: { ...red, target: 1 }, quote: first }] }
  expect(check({ review: perTicket })).toMatchObject({ focus: [true, true] })
  expect(check({ review: { ...perTicket, complete: true } })).toContain('注序')
})

it.each([false, true])('完整性 %s 均拒绝遗漏、错引、改球色、保排、软硬、注序和整组关系', complete => {
  const inspect = (rules: Rule[], evidence = [first, second]) =>
    check({ spec: { count: 2, rules }, evidence, review: { complete, facts } })
  for (const wrong of [rule('keep_blue', [8, 12]), rule('avoid_red', [8, 12]), rule('keep_red', [8]),
    { ...red, soft: true }, { ...red, target: 2 }]) expect(inspect([wrong, blue])).toContain(invalidPlan)
  expect(inspect([red], [first])).toContain(invalidPlan)
  expect(inspect([red, rule('overlap', [0])])).toContain(invalidPlan)
  expect(inspect([red, blue], [first, first])).toContain('引用的原话')
  expect(inspect([red, blue, blue], [first, second, first])).toContain('引用的原话')
})

it('区间以可行上下界为准，备选蓝球只能作为一个选择池', () => {
  const rules = [rule('span', [16, 32]), rule('sum', [21, 119]), rule('keep_blue', [8, 12])]
  const answer = [rule('span', [16, 999]), rule('sum', [0, 119]), rule('keep_blue', [12, 8])]
  const inspect = (proposed: Rule[]) => check({ spec: { count: 2, rules: proposed }, evidence: proposed.map(() => message),
    review: { complete: true, facts: rules.map(rule => ({ rule, quote: message })) } })
  expect(inspect(answer)).toMatchObject({ focus: [false, false, false] })
  expect(inspect([rule('span', [17, 32]), ...answer.slice(1)])).toContain(invalidPlan)
  expect(inspect([...answer.slice(0, 2), rule('keep_blue', [8]), rule('keep_blue', [12])])).toContain(invalidPlan)
})

it.each(['。', '；', '！'])('自然语言的下一句不继承快捷指令的注序 · %s', boundary => {
  const first = '第一注三奇三偶', second = '保留红球08'
  const text = '给我两注，' + first + boundary + second
  const rules = [rule('odd', [3], 1), rule('keep_red', [8])]
  const shortcut = [rules[0], { ...rules[1], target: 1 }]
  expect(solveIntent(text)).toEqual({ count: 2, rules: shortcut })
  const inspect = (rules: Rule[]) => reviewPlan(text, { ...ready, spec: { count: 2, rules }, evidence: [first, second],
    review: { complete: true, facts: [{ rule: rules[0], quote: first }, { rule: rules[1], quote: second }] } }, ctx)
  expect(inspect(rules)).toMatchObject({ focus: [false, false] })
  expect(inspect(shortcut)).toContain(invalidPlan)
})

it('提案与服务端证据同时错误时，本机仍独立核对注数、期数、号码、保排、注序和执行顺序', () => {
  const quote = '第一注排除蓝球08'
  const prompt = '按近10期做两份，' + quote
  const inspect = (rule: Rule, change: Partial<Reply> = {}) => reviewPlan(prompt, {
    ...ready, periods: 10, workflow: { steps: ['sample', 'solve', 'verify'], need: null },
    evidence: [quote], spec: { count: 2, rules: [rule] }, review: { complete: true, facts: [{ rule, quote }] }, ...change,
  }, ctx)
  const correct = rule('avoid_blue', [8], 1)
  expect(inspect(correct)).toMatchObject({ focus: [false] })
  for (const wrong of [rule('keep_blue', [8], 1), rule('avoid_blue', [1], 1), { ...correct, target: 2 }]) {
    expect(inspect(wrong)).toContain(invalidPlan)
  }
  expect(inspect(correct, { periods: 7 })).toContain(invalidPlan)
  expect(inspect(correct, { spec: { count: 3, rules: [correct] } })).toContain(invalidPlan)
  expect(inspect(correct, { workflow: { steps: ['solve', 'verify'], need: null } })).toContain(invalidPlan)
})

it.each(['头两张', '头2张', '前两张'])('跨组引文保留首尾目标，后续共同要求可以逐注展开 · %s', initial => {
  const lead = '蓝色先安排', a = initial + '都定为06', b = '后两张都定为11'
  const common = '四张一律不要这两个号'
  const both = a + '，' + b
  const shared = both + '。再管红的，' + common
  const text = '想好了，四张。' + lead + '，' + shared + '。'
  const blues = [6, 6, 11, 11].map((n, i) => rule('keep_blue', [n], i + 1))
  const exclude = rule('avoid_red', [6, 11])
  const facts = [...blues.map((rule, i) => ({ rule, quote: i < 2 ? a : b })), { rule: exclude, quote: common }]
  const original = blues.map((_, i) => lead + '，' + (i < 2 ? a : both))
  const inspect = (reds: Rule[], citations: string[], blue = blues, sources = original) => reviewPlan(text, {
    ...ready, spec: { count: 4, rules: [...blue, ...reds] }, evidence: [...sources, ...citations], review: { complete: false, facts },
  }, ctx)
  expect(inspect([exclude], [shared])).toMatchObject({ focus: [false, false, false, false, false] })
  const split = blues.map((_, i) => ({ ...exclude, target: i + 1 }))
  expect(inspect(split, split.map(() => shared))).toMatchObject({ rows: ctx.history })
  const tail = shared.slice(shared.indexOf(b))
  const repeat = split.map(r => ({ ...r, values: [11] }))
  expect(inspect([exclude, ...repeat], [shared, ...repeat.map(() => tail)])).toContain(invalidPlan)
  expect(inspect([exclude], [tail])).toContain(invalidPlan)
  expect(inspect([exclude], [shared], blues.slice().reverse())).toContain(invalidPlan)
  expect(inspect([exclude], [shared], blues, [b, ...original.slice(1)])).toContain(invalidPlan)
  expect(inspect(split.slice(1), split.slice(1).map(() => shared))).toContain(invalidPlan)
})

it.each(['头两张', '头2张', '头二张'])('没有服务端证据时也须核对头部子集的范围 · %s', head => {
  const clause = head + '保留蓝球06'
  const text = '给我四张，' + clause
  const inspect = (targets: number[]) => reviewPlan(text, { ...ready,
    spec: { count: 4, rules: targets.map(target => rule('keep_blue', [6], target)) },
    evidence: targets.map(() => clause), review: { complete: false, facts: [] },
  }, ctx)
  expect(inspect([1, 2])).toMatchObject({ focus: [true, true] })
  for (const wrong of [[0], [1], [3, 4]]) expect(inspect(wrong)).toContain(invalidPlan)
})

it.each([
  ['我和朋友各要一张，一共两张', 2],
  ['每人拿两份，合计四份', 4],
  ['我和同事各来一组，总共二组', 2],
  ['总计三注，每位选一注', 3],
] as const)('每人份数和总注数按各自语义核对 · %s', (lead, count) => {
  const optional = '要是能让' + (count === 2 ? '两' : count) + '张都没连号就更好，做不到也行'
  const text = lead + '。红球都得带31，第一张蓝色选12，第二张蓝色选07。' + optional + '。'
  const rules = [rule('keep_red', [31]), rule('keep_blue', [12], 1), rule('keep_blue', [7], 2), rule('run', [1], 0, true)]
  const evidence = ['红球都得带31', '第一张蓝色选12', '第二张蓝色选07', optional]
  const inspect = (size: number) => reviewPlan(text, { ...ready, spec: { count: size, rules }, evidence,
    review: { complete: false, facts: rules.slice(1, 3).map((rule, i) => ({ rule, quote: evidence[i + 1] })) } }, ctx)
  expect(inspect(count)).toMatchObject({ focus: [true, false, false, true] })
  expect(inspect(count === 2 ? 3 : 2)).toContain(invalidPlan)
})

it.each([false, true])('历史频次超出显式窗口时只阻止硬性要求 · 软性 %s', soft => {
  const inspect = (min: number) => {
    const source = '每注' + (soft ? '尽量' : '') + '至少两个红球出现至少' + min + '次'
    const request = rule('frequency', [2, min], 0, soft)
    return reviewPlan('给我两注，参考最近5期，' + source, { ...ready, spec: { count: 2, rules: [request] },
      evidence: [source], periods: 5, workflow: { steps: ['sample', 'frequency', 'solve', 'verify'], need: null },
      review: { complete: true, facts: [{ rule: request, quote: source }] } }, ctx)
  }
  expect(inspect(5)).toMatchObject({ rows: all.slice(-5) })
  if (soft) expect(inspect(6)).toMatchObject({ rows: all.slice(-5) })
  else expect(inspect(6)).toContain('出现次数')
})

const uncertain = { facts: [], complete: false }

it.each(['先说蓝球', '关于蓝号', '蓝色先安排'])('明确球色主题沿用到同句内各个点名的对象 · %s', topic => {
  const pair = '前两张优先用双数', last = '末张请给我一个奇数', exclude = '红号不要13'
  const prompt = '来三张，' + [topic, pair, last].join('，') + '。' + exclude + '。'
  const evidence = [topic + '，' + pair, topic + '，' + pair, [topic, pair, last].join('，'), exclude]
  const rules = [rule('blue_odd', [0], 1, true), rule('blue_odd', [0], 2, true),
    rule('blue_odd', [1], 3), rule('avoid_red', [13])]
  const inspect = (rs: Rule[]) => reviewPlan(prompt, { ...ready, spec: { count: 3, rules: rs },
    evidence, review: uncertain }, ctx)
  expect(inspect(rules)).toMatchObject({ rows: ctx.history })
  for (const changed of [rule('odd', [1], 3), rule('blue_odd', [0], 3), rule('blue_odd', [1], 3, true)]) {
    expect(inspect([rules[0], rules[1], changed, rules[3]])).toContain(invalidPlan)
  }
  expect(inspect([{ ...rules[0], soft: false }, ...rules.slice(1)])).toContain(invalidPlan)
})

it.each(['先说蓝球。', '先说蓝球，再说红球，', '第一注蓝球，', '先说红号，'])(
  '红球计数不继承已经结束或只属于某注的球色主题 · %s', prefix => {
    const last = '第二注请给我一个奇数'
    const inspect = (r: Rule) => reviewPlan('来两注，' + prefix + last, { ...ready,
      spec: { count: 2, rules: [r] }, evidence: [last], review: uncertain }, ctx)
    expect(inspect(rule('odd', [1], 2))).toMatchObject({ rows: ctx.history })
    expect(inspect(rule('blue_odd', [1], 2))).toContain(invalidPlan)
  })

it('已指定红球个数时不再沿用前面的蓝球主题', () => {
  const pair = '前两张红球一个奇数', last = '末张给我一个偶数'
  const text = '来三张，先说蓝球，' + pair + '，' + last
  const inspect = (kind: 'odd' | 'blue_odd') => reviewPlan(text, { ...ready, spec: { count: 3,
    rules: [rule(kind, [1], 1), rule(kind, [1], 2), rule('odd', [5], 3)] },
    evidence: [pair, pair, last], review: uncertain }, ctx)
  expect(inspect('odd')).toMatchObject({ rows: ctx.history })
  expect(inspect('blue_odd')).toContain(invalidPlan)
})

it.each([
  ['蓝色本想定06，算了', '蓝色改定12'],
  ['蓝球原来想固定06', '蓝球换成12'],
  ['蓝号原打算选06，不对', '蓝球改为12'],
])('新选号单注的暂定值有同题依据 · %s', (before, after) => {
  const text = ['来一注', before, after, '红球一定得留06'].join('，')
  const rules = [rule('keep_blue', [12]), rule('keep_red', [6])]
  expect(planProblem(text)).toBe('')
  expect(reviewPlan(text, { ...ready, spec: { count: 1, rules }, evidence: [after, '红球一定得留06'],
    review: uncertain }, ctx)).toMatchObject({ rows: ctx.history })
  for (const wrong of ['上一注，' + text, text + '，把红球06换成28', text.replace(before, '红球保留06'),
    text.replace(before, '蓝球排除06'), text.replace(before, '蓝球本想用06和08')]) {
    expect(planProblem(wrong), wrong).toContain('改号')
  }
})

it.each([
  ['前两注蓝球固定08', '第二注蓝球改为13', 'keep_blue', 8, 13, 2],
  ['前两注保留红球12，不对', '第一注的红球换成23', 'keep_red', 12, 23, 1],
  ['第1至2注蓝号本想选03', '第二注蓝号改用11', 'keep_blue', 3, 11, 2],
] as const)('局部改口只替换被点名的那一注 · %s %s', (before, after, kind, old, next, target) => {
  const last = '后两注蓝球固定06'
  const common = '每注' + (kind === 'keep_blue' ? '红球保留' : '蓝球排除') + String(old).padStart(2, '0')
  const text = ['来四注', before, after, last, common].join('，') + '。'
  const quotes = [before.split('，')[0], after, last, last, common]
  const rules = [rule(kind, [old], 3 - target), rule(kind, [next], target), rule('keep_blue', [6], 3),
    rule('keep_blue', [6], 4), rule(kind === 'keep_blue' ? 'keep_red' : 'avoid_blue', [old])]
  // Make the server's review mirror the proposal, even for the wrong ones.
  // The browser must still verify the scoped change against the original.
  const inspect = (rs: Rule[], evidence = quotes, prompt = text) => reviewPlan(prompt, {
    ...ready, spec: { count: 4, rules: rs }, evidence,
    review: { complete: true, facts: rs.map((rule, i) => ({ rule, quote: evidence[i] })) },
  }, ctx)
  expect(planProblem(text)).toBe('')
  expect(inspect(rules)).toMatchObject({ focus: Array(5).fill(false) })
  for (let i = 0; i < rules.length; i++) {
    expect(inspect(rules.filter((_, j) => j !== i), quotes.filter((_, j) => j !== i))).toContain(invalidPlan)
  }
  expect(inspect([...rules, rule(kind, [old], target)], [...quotes, text])).toContain(invalidPlan)
  expect(inspect([rule(kind, [next], 3 - target), ...rules.slice(1)])).toContain(invalidPlan)
  expect(inspect([rules[0], rule(kind, [old], target), ...rules.slice(2)])).toContain(invalidPlan)
  expect(inspect([rules[0], { ...rules[1], soft: true }, ...rules.slice(2)])).toContain(invalidPlan)
  for (const prefix of ['刚才的', '上次的', '这四注', '沿用已存方案', '照号码单']) {
    expect(planProblem(prefix + '，' + text)).toContain('改号')
  }
})

it.each(['前两注排除红球08', '前两注保留红球08和12', '前两注尽量保留红球08', '前两注保留蓝球08',
  '前两注保留红球08，蓝球固定06', '每注保留红球08'])('改口不能删除不相关或不确定的条件 · %s', before => {
  const after = '第二注红球改为13'
  const text = ['来三注', before, after].join('，')
  const rules = [rule('keep_red', [8], 1), rule('keep_red', [13], 2)]
  expect(reviewPlan(text, { ...ready, spec: { count: 3, rules }, evidence: [before, after], review: uncertain }, ctx))
    .toContain(invalidPlan)
})

it.each([
  ['帮忙想一张', '蓝色碰到07就换一个', 'avoid_blue', 7],
  ['请配一注', '如果抽到红号22就换一颗', 'avoid_red', 22],
  ['给我一组', '若红球选到08则换个', 'avoid_red', 8],
] as const)('新选号中遇到某个号就换，相当于排除 · %s %s', (lead, phrase, kind, number) => {
  const text = lead + '，' + phrase + '。'
  const inspect = (candidate: Rule) => reviewPlan(text, { ...ready, spec: { count: 1, rules: [candidate] },
    evidence: [phrase], review: uncertain }, ctx)
  expect(planProblem(text)).toBe('')
  expect(inspect(rule(kind, [number]))).toMatchObject({ instruction: { label: text,
    solve: { interpretation: { evidence: [phrase] } } } })
  expect(inspect(rule(kind === 'avoid_blue' ? 'keep_blue' : 'keep_red', [number]))).toContain(invalidPlan)
  expect(inspect(rule(kind, [number + 1]))).toContain(invalidPlan)
})

it('明确的新选号与对现有号码的修改、仅本机处理仍要区分', () => {
  const request = '帮忙想一张，红色先挑三个双数。蓝球遇到07就换一个。'
  for (const prefix of ['刚才那注', '上一注', '照之前的要求', '按已存方案', '沿用收藏', '把红球22换成08']) {
    expect(planProblem(prefix + '，' + request), prefix).toContain('改号')
  }
  for (const prefix of ['仅在本机', '请勿外传', '不要用AI']) {
    expect(planProblem(prefix + '，' + request)).toContain('本机')
  }
  for (const edit of ['蓝球遇到07就换一个', '来一张，换一个蓝球', '配一注，红号遇到08就换成09']) {
    expect(planProblem(edit), edit).toContain('改号')
  }
})

it.each(['加起来这三注的蓝号全都得不一样', '合计三注蓝球不同', '一共三注都要蓝球不同'])(
  '阶段总计可以带有整组要求 · %s', total => {
    const first = '先给我一注，红球不要19', next = '再给两注，红色都留着19'
    const text = first + '。' + next + '。' + total + '。'
    const rules = [rule('avoid_red', [19], 1), rule('keep_red', [19], 2), rule('keep_red', [19], 3),
      rule('distinct_blue', [])]
    const inspect = (rs: Rule[], count = 3) => reviewPlan(text, { ...ready, spec: { count, rules: rs },
      evidence: [first, next, next, total], review: uncertain }, ctx)
    expect(inspect(rules)).toMatchObject({ rows: ctx.history })
    expect(inspect(rules, 4)).toContain(invalidPlan)
    expect(inspect([{ ...rules[0], target: 2 }, ...rules.slice(1)])).toContain(invalidPlan)
    expect(planProblem(text.replace('三注', '四注'))).toContain('未发送')
  })

it('仅剩一份时，另一份可以引用前一份的号码并指定相反要求', () => {
  const source = '第一份蓝球固定09', second = '另一份排除蓝球09'
  const text = '帮忙做两份，' + source + '，' + second + '。'
  const inspect = (target: number) => reviewPlan(text, { ...ready, spec: { count: 2,
    rules: [rule('keep_blue', [9], 1), rule('avoid_blue', [9], target)] },
    evidence: [source, source + '，' + second], review: uncertain }, ctx)
  expect(inspect(2)).toMatchObject({ rows: ctx.history })
  expect(inspect(1)).toContain(invalidPlan)
  expect(inspect(0)).toContain(invalidPlan)
})
