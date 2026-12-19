import { expect, it } from 'vitest'
import { previewHistory } from '../data/preview'
import type { components } from '../data/api.generated'
import { invalidPlan, planProblem, reviewPlan } from './conditionPlan'
import { createHistory } from './picker'
import type { Draw } from './draw'
it.each(['份', '组', '单', '个方案'])('部分解析到球号时不能推断作用域，逐项保留各份的相反要求 · %s', unit => {
  const mutuallyExclusive = ['第一' + unit + '保留蓝球09', '第二' + unit + '排除蓝球09']
  const prompt = '来两注，' + mutuallyExclusive.join('，')
  const rules = [rule('keep_blue', [9], 1), rule('avoid_blue', [9], 2)]
  expect(reviewPlan(prompt, ready(rules, mutuallyExclusive, 2), ctx)).toMatchObject({
    instruction: { solve: { spec: { rules } } },
  })
  expect(reviewPlan(prompt, ready(rules.slice(0, 1), mutuallyExclusive.slice(0, 1), 2), ctx)).toContain(invalidPlan)
})

it('独立陈述的共同条件与只有回指的请求分开处理', () => {
  for (const n of [2, 3, 4]) {
    const prompt = n + '组按相同的条件，红色的大小各一半'
    expect(planProblem(prompt)).toBe('')
    expect(reviewPlan(prompt, ready([rule('small', [3])], ['大小各一半'], n), ctx))
      .toMatchObject({ instruction: { count: n } })
  }
  expect(planProblem('同样的条件，再选一注')).toBeTruthy()
})

type Reply = components['schemas']['PlanReply']
type Rule = components['schemas']['SolveRule']
const all = previewHistory.map(r => ({ ...r, resultState: 'verified' as const }))
const ctx = { all, history: all.slice(-9), previousCode: all.at(-1)!.code, draft: createHistory().present }
const rule = (kind: Rule['kind'], values: number[], target = 0, soft = false): Rule => ({ kind, target, values, soft })
function ready(rules: Rule[], evidence: string[], count = 1, periods: number | null = null): Reply {
  return { request_id: crypto.randomUUID(), status: 'ready', spec: { count, rules }, periods, evidence }
}
const message = '参照最近十七期，帮着凑两注，蓝球别撞车，第二注最好多放一个红球11'
const example = ready([rule('distinct_blue', []), rule('keep_red', [11], 2, true)],
  ['蓝球别撞车', '第二注最好多放一个红球11'], 2, 17)

it('纠错授权只属于当次请求，首次通过也必须核实实际次数', () => {
  const first: Reply = { ...example, requests: 1, repair_reason: null }
  const fixed: Reply = { ...example, requests: 2, repair_reason: 'target' }
  expect(reviewPlan(message, first, ctx, true)).toEqual(reviewPlan(message, example, ctx))
  expect(reviewPlan(message, fixed, ctx, true)).toMatchObject({ instruction: {
    localOnly: true, solve: { spec: example.spec, interpretation: { corrected: 'target' } },
  } })
  for (const reply of [first, fixed]) expect(reviewPlan(message, reply, ctx)).toBe(invalidPlan)
  for (const data of [
    {}, { requests: 2 }, { repair_reason: null }, { requests: 1, repair_reason: 'scope' },
    { requests: 2, repair_reason: null }, { requests: 2, repair_reason: 'conflict' },
    { requests: 1, repair_reason: undefined }, { requests: 2, repair_reason: '__proto__' },
    { requests: 2, repair_reason: ['schema'] }, { requests: '2', repair_reason: 'evidence' },
    { requests: 3, repair_reason: 'scope' }, { requests: 2, repair_reason: 'ball', extra: true },
  ]) expect(reviewPlan(message, { ...example, ...data } as Reply, ctx, true)).toBe(invalidPlan)
})

it.each(['schema', 'target', 'scope', 'ball', 'measure', 'evidence'] as const)(
  '第二次收到 %s 纠错回执后仍须独立核对条件，澄清和拒绝不会生成号码', reason => {
    const fixed: Reply = { ...example, requests: 2, repair_reason: reason }
    const check = (change: Partial<Reply>) => reviewPlan(message, { ...fixed, ...change }, ctx, true)
    expect(check({})).toMatchObject({ instruction: { solve: { interpretation: { corrected: reason } } } })
    for (const bad of [
      { ...fixed, periods: 9 }, { ...fixed, evidence: ['伪造原话', '不应出现的内容'] },
      { ...fixed, spec: { count: 2, rules: [rule('distinct_blue', []), rule('keep_red', [11], 1, true)] } },
    ]) {
      const notice = check(bad)
      expect(notice).toContain(invalidPlan)
      expect(notice).toContain('DeepSeek 2 次')
      expect(notice).not.toContain('不应出现的内容')
    }
    for (const status of ['clarify', 'unsupported'] as const) {
      const notice = check({ status, spec: null, periods: null, evidence: [] })
      expect(notice).toContain('DeepSeek 2 次')
      expect(notice).toContain('未生成号码')
      expect(notice).not.toContain('已纠错')
      if (reason === 'measure') expect(notice).toContain('奇偶、大小')
    }
  })

it('授权纠错后如遇明确冲突，首次即可停止并提示核对', () => {
  const reply: Reply = { ...example, requests: 1, repair_reason: 'conflict', status: 'clarify',
    spec: null, periods: null, evidence: [] }
  const notice = reviewPlan(message, reply, ctx, true)
  expect(notice).toContain('DeepSeek 1 次')
  expect(notice).toContain('条件有冲突')
  expect(notice).toContain('未生成号码')
  expect(reviewPlan(message, { ...reply, requests: 2 }, ctx, true)).toBe(invalidPlan)
})

it('口语不需要本机先完整读懂才能预览，求解端只能收到确认的条件', () => {
  const draft = createHistory({ reds: [3], blue: 5 }).present
  const result = reviewPlan(message, example, { ...ctx, draft })
  if (typeof result === 'string') throw Error(result)
  expect(result.rows).toEqual(all.slice(-17))
  expect(result.instruction).toEqual({ label: message, action: 'ask', count: 2, localOnly: true,
    draft: { ...draft, pick: draft.locked }, solve: { spec: example.spec, previous: undefined,
      interpretation: { evidence: example.evidence, periods: 17 } } })
})

it.each(['不要发送给模型，替我配三注', '只在本机做，别联网', '只分析走势', '不要生成号码',
  '把上一注的蓝球换成12', '同样的要求，再来一注', '我的生日是12月10日', 'https://example.invalid',
  '', ' ', '一'.repeat(2001)])('禁止外发、旧注编辑或不安全的原话会留在本机 %s', text => {
    expect(planProblem(text)).toBeTruthy()
    expect(typeof reviewPlan(text, example, ctx)).toBe('string')
  })

it.each(['clarify', 'unsupported'] as const)('无法完整转换时停止，不运行部分计划 %s', status => {
  const reply = { ...example, status, spec: null, periods: null, evidence: [] }
  expect(typeof reviewPlan(message, reply, ctx)).toBe('string')
  for (const injected of [{ spec: example.spec }, { periods: 17 }, { evidence: example.evidence }]) {
    expect(reviewPlan(message, { ...reply, ...injected }, ctx)).toBe(invalidPlan)
  }
})

it('拒绝多余字段、伪造依据、无效作用域、注数或样本悄然改变', () => {
  const spec = example.spec!
  for (const change of [
    { answer: '号码' }, { candidate: {} }, { status: 'pending' }, { periods: 1000 }, { periods: 10 },
    { periods: null }, { evidence: null }, { evidence: ['蓝球别撞车'] }, { evidence: ['重新改写', message] },
    { spec: null }, { spec: { ...spec, count: 3 } }, { spec: { ...spec, extra: true } },
    ...[{ target: 1 }, { soft: 1 }, { values: [2] }, { cmd: 'run' }, { kind: 'tool' }].map(bad =>
      ({ spec: { ...spec, rules: [{ ...spec.rules[0], ...bad }, spec.rules[1]] } })),
  ]) expect(reviewPlan(message, { ...example, ...change } as Reply, ctx), JSON.stringify(change)).toContain(invalidPlan)
})

it.each([1, 2, 3, 4, 5])('保留和排除可以拆成多条，漏号、切换球色或放宽条件会被拒绝 · %i 注', count => {
  const prompt = '我想配' + count + '注，保留红球08和17，排除蓝球06'
  const rules = [rule('keep_red', [8]), rule('keep_red', [17]), rule('avoid_blue', [6])]
  const reply = (rs: Rule[]) => ready(rs, rs.map(() => prompt), count)
  expect(reviewPlan(prompt, reply(rules), ctx)).toMatchObject({ rows: ctx.history })
  for (const bad of [rules.slice(1), [rules[0], rules[1], rule('avoid_red', [6])],
    [rules[0], rules[2], rule('keep_red', [17], 0, true)]]) {
    expect(reviewPlan(prompt, reply(bad), ctx)).toContain(invalidPlan)
  }
})

it('本机已经明确的形态条件必须完整对应，保留整组与单注的区别', () => {
  const prompt = '给我三注，每注三奇三偶，蓝球都不同'
  const good = [rule('odd', [3]), rule('distinct_blue', [])]
  const check = (rules: Rule[]) => reviewPlan(prompt, ready(rules, rules.map(() => prompt), 3), ctx)
  expect(check(good)).toMatchObject({ rows: ctx.history })
  for (const wrong of [rule('odd', [2]), rule('odd', [3], 1), rule('odd', [3], 0, true)]) {
    expect(check([wrong, good[1]])).toContain(invalidPlan)
  }
  expect(check(good.slice(0, 1))).toContain(invalidPlan)
})

it('按已核实样本取数，避开上期独立核对紧邻开奖，不能借更早的一期替代', () => {
  const prompt = '按近18期挑一注，避开上一期'
  const reply = ready([rule('avoid_previous', [])], ['避开上一期'], 1, 18)
  expect(reviewPlan(prompt, reply, ctx)).toMatchObject({ rows: all.slice(-18),
    instruction: { solve: { previous: all.at(-1) } } })
  const last: Draw = { ...all.at(-1)!, resultState: 'pending', reds: [], blue: null }
  expect(typeof reviewPlan(prompt, reply, { ...ctx, all: [...all.slice(0, -1), last] })).toBe('string')
  expect(typeof reviewPlan(prompt, reply, { ...ctx, previousCode: null })).toBe('string')
  expect(typeof reviewPlan(prompt, reply, { ...ctx, all: ctx.history })).toBe('string')
})

it.each(['张', '份', '套', '组', '注', '个方案'])('同色同号的相反操作不能调换、扩展或遗漏注序 · %s', unit => {
  const clauses = ['第一' + unit + '保留蓝球07', '第二' + unit + '排除蓝球07', '每' + unit + '保留红球07']
  const good = [rule('keep_blue', [7], 1), rule('avoid_blue', [7], 2), rule('keep_red', [7])]
  for (const order of [[0, 1, 2], [1, 2, 0], [2, 0, 1]]) {
    const prompt = '帮我凑三' + unit + '，' + order.map(i => clauses[i]).join('，')
    const check = (rules: Rule[], count = 3, quotes = rules.map(() => prompt)) =>
      reviewPlan(prompt, ready(rules, quotes, count), ctx)
    expect(check(good), prompt).toMatchObject({ rows: ctx.history })
    expect(check(good, 2)).toContain(invalidPlan)
    expect(check(good, 3, [clauses[1], clauses[0], clauses[2]])).toContain(invalidPlan)
    for (let i = 0; i < good.length; i++) {
      expect(check(good.filter((_, j) => j !== i))).toContain(invalidPlan)
      for (const target of [0, 1, 2, 3].filter(t => t !== good[i].target)) {
        expect(check(good.map((r, j) => i === j ? { ...r, target } : r)), prompt).toContain(invalidPlan)
      }
    }
  }
})

it.each(['第一、三注', '第 1 和第 3 张', '第一套与第三套', '第１、第３份', '第1组和第3组'])(
  '非连续多个目标共享一段原话，规则顺序独立于原文 · %s', subject => {
    const shared = subject + '都要保留红球08、15'
    const prompt = shared + '，第二注蓝球别带08，帮我来四组'
    const good = [rule('keep_red', [8, 15], 3), rule('avoid_blue', [8], 2),
      rule('keep_red', [15], 1), rule('keep_red', [8], 1)]
    const check = (rules: Rule[]) => reviewPlan(prompt, ready(rules,
      rules.map(r => r.kind === 'keep_red' ? shared : '第二注蓝球别带08'), 4), ctx)
    expect(check(good), prompt).toMatchObject({ rows: ctx.history })
    expect(check(good.slice(0, -1))).toContain(invalidPlan)
    expect(check([{ ...good[0], target: 4 }, ...good.slice(1)])).toContain(invalidPlan)
    expect(check([rule('keep_red', [8, 15]), good[1]])).toContain(invalidPlan)
  })

it.each(['前两份', '第1至2组', '第一张和第二张'])('子集的形态要求与整组关系分别核对 · %s', subject => {
  const prompt = '替我安排四份，' + subject + '三奇三偶，任意两份最多重复两个红球，蓝球别重样'
  const good = [rule('distinct_blue', []), rule('odd', [3], 2), rule('overlap', [2]), rule('odd', [3], 1)]
  const check = (rules: Rule[]) => reviewPlan(prompt, ready(rules, rules.map(() => prompt), 4), ctx)
  expect(check(good)).toMatchObject({ rows: ctx.history })
  for (const omit of good) expect(check(good.filter(r => r !== omit))).toContain(invalidPlan)
  expect(check([rule('overlap', [3]), ...good.filter(r => r.kind !== 'overlap')])).toContain(invalidPlan)
})

it('逐注表达了全部共同要求可以通过，备选蓝球是单个集合', () => {
  const prompt = '给我两注，每注三奇三偶，每注蓝球03或08'
  const good = [rule('odd', [3], 1), rule('odd', [3], 2), rule('keep_blue', [8, 3])]
  const check = (rules: Rule[]) => reviewPlan(prompt, ready(rules, rules.map(() => prompt), 2), ctx)
  expect(check(good)).toMatchObject({ rows: ctx.history })
  expect(check([good[0], good[1], rule('keep_blue', [3]), rule('keep_blue', [8])])).toContain(invalidPlan)
})

it('明确创建新组合可以分别指定蓝球，引用已有号码时不能借此取消限制', () => {
  for (const unit of ['份', '组', '注']) {
    const clauses = ['第一' + unit + '蓝球应该是08', '第二' + unit + '蓝球应该是16']
    const prompt = '请给我两' + unit + '，' + clauses.join('，')
    const good = [rule('keep_blue', [8], 1), rule('keep_blue', [16], 2)]
    expect(planProblem(prompt)).toBe('')
    expect(reviewPlan(prompt, ready(good, clauses, 2), ctx)).toMatchObject({ rows: ctx.history })
    expect(reviewPlan(prompt, ready(good.slice().reverse(), clauses, 2), ctx)).toContain(invalidPlan)
    expect(planProblem('帮我把之前的两' + unit + '，第二' + unit + '蓝球改为08')).toBeTruthy()
  }
})

it.each([['两', 2], ['四', 4]] as const)('重新指明全部方案时不沿用前一注 · %s 份', (amount, count) => {
  const lines = ['末一份蓝球留09', amount + '个都不要红球13']
  const prompt = '帮我出' + amount + '份，' + lines.join('。')
  const last = rule('keep_blue', [9], count)
  expect(reviewPlan(prompt, ready([last, rule('avoid_red', [13])], lines, count), ctx))
    .toMatchObject({ rows: ctx.history })
  expect(reviewPlan(prompt, ready([last, rule('avoid_red', [13], count)], lines, count), ctx))
    .toContain(invalidPlan)
})

it('完整分配后剩余的自由选择不能当作新增一注', () => {
  const lines = ['前两组保留蓝球02', '后两组保留蓝球16']
  const rules = [2, 2, 16, 16].map((n, i) => rule('keep_blue', [n], i + 1))
  const msg = '来四组，' + lines.join('，') + '。其余随意。'
  expect(reviewPlan(msg, ready(rules, [lines[0], lines[0], lines[1], lines[1]], 4), ctx))
    .toMatchObject({ rows: ctx.history })
})

it('球号不能借用总数、序号和期数，显式条件外的口语仍可由模型补充', () => {
  const prompt = '给我四份，第二份红球保留08，最近20期，再让另外几组的蓝色有点变化'
  const check = (n: number) => reviewPlan(prompt, ready([rule('keep_red', [n], 2)], [prompt], 4, 20), ctx)
  expect(check(8)).toMatchObject({ rows: all.slice(-20) })
  for (const n of [2, 4, 20]) expect(check(n)).toContain(invalidPlan)
})

it.each([
  ['头一份', '中间那份', '末一份'],
  ['第一个注', '第２个注', '第三个注'],
  ['首张', '中间一张', '最后那张'],
])('相对位置和带量词的序号都指向单独的注 · %s', (first, middle, last) => {
  const clauses = [first + '保留红球07', middle + '保留红球12', last + '保留红球22']
  const prompt = '做三份，' + clauses.join('，')
  const good = [rule('keep_red', [7], 1), rule('keep_red', [12], 2), rule('keep_red', [22], 3)]
  const check = (rules: Rule[]) => reviewPlan(prompt, ready(rules, clauses, 3), ctx)
  expect(check(good)).toMatchObject({ rows: ctx.history })
  for (const target of [0, 1, 3]) expect(check([good[0], { ...good[1], target }, good[2]])).toContain(invalidPlan)
})

it.each(['前面两注', '除了第3注外其余每注', '除了第三注以外，另外每注', '除去末份以外，剩下两份', '第三份除外，其他的',
  '第三份以外', '最后一份之外'])(
  '子集和补集均不能扩成每注 · %s', subject => {
    const text = subject + '蓝球固定07'
    const prompt = '请来三份，' + text
    const check = (targets: number[]) => reviewPlan(prompt, ready(targets.map(t => rule('keep_blue', [7], t)),
      targets.map(() => text), 3), ctx)
    expect(check([1, 2])).toMatchObject({ rows: ctx.history })
    for (const wrong of [[0], [1], [3], [2, 3]]) expect(check(wrong)).toContain(invalidPlan)
  })

it.each(['红球08留给第一份', '请把红球08放进首注', '将红球08只放在第一个注'])(
  '先出现的球号绑定到后面的受词 · %s', clause => {
    const clauses = [clause, '蓝球06不要给第二份']
    const prompt = '帮我做三份，' + clauses.join('，')
    const good = [rule('keep_red', [8], 1), rule('avoid_blue', [6], 2)]
    const check = (rules: Rule[]) => reviewPlan(prompt, ready(rules, rules.map(() => prompt), 3), ctx)
    expect(check(good)).toMatchObject({ rows: ctx.history })
    expect(check([rule('keep_red', [8], 2), rule('avoid_blue', [6], 1)])).toContain(invalidPlan)
    expect(check([rule('keep_red', [8]), good[1]])).toContain(invalidPlan)
    expect(check([good[0], rule('keep_blue', [6], 2)])).toContain(invalidPlan)
  })

it('后置受词可以同时指向非连续多注', () => {
  const text = '来四组，红球08留给第一组和第三组'
  const check = (targets: number[]) => reviewPlan(text, ready(targets.map(t => rule('keep_red', [8], t)),
    targets.map(() => text), 4), ctx)
  expect(check([1, 3])).toMatchObject({ rows: ctx.history })
  expect(check([1])).toContain(invalidPlan)
  expect(check([0])).toContain(invalidPlan)
})

it.each(['给我三份，红球06放在哪一份之后再定', '来三组，先挑一组放红球08',
  '做两张，其中一张的蓝球固定07', '生成三注，任选一注要保留红球05'])(
  '未指定对象的部分注不能静默扩大到所有注，也不外发 · %s', text => {
    expect(planProblem(text)).toContain('未发送')
    expect(typeof reviewPlan(text, ready([rule('keep_red', [8])], [text], 3), ctx)).toBe('string')
  })

it('明确的新一批号码可以分注换球，原有方案和本机限制不能借此绕过', () => {
  const text = '给我做三个注，第一注蓝球08，第二注蓝球换成09，第三注蓝球11'
  const rules = [8, 9, 11].map((n, i) => rule('keep_blue', [n], i + 1))
  expect(planProblem(text)).toBe('')
  expect(reviewPlan(text, ready(rules, rules.map(() => text), 3), ctx)).toMatchObject({ rows: ctx.history })
  for (const prefix of ['刚才', '前面已有的', '之前', '不要外发，']) expect(planProblem(prefix + text)).toBeTruthy()
  for (const prompt of ['做三份，每份蓝球任选一个，03或06', '来四注，任意两注最多重一个红球',
    '做两张，各有一个蓝球，从08和09任选其一']) expect(planProblem(prompt), prompt).toBe('')
})

it('重新强调所有票时结束之前的单注范围', () => {
  const text = '来三份，第二份红球留09，蓝色全都不要06'
  const check = (target: number) => reviewPlan(text,
    ready([rule('keep_red', [9], 2), rule('avoid_blue', [6], target)], ['第二份红球留09', '蓝色全都不要06'], 3), ctx)
  expect(check(0)).toMatchObject({ rows: ctx.history })
  expect(check(2)).toContain(invalidPlan)
})

it.each([
  ['首尾两份', '中间两份', [1, 4]],
  ['两端', '剩余未点名的两份', [1, 4]],
  ['第二、四份', '其余两份', [2, 4]],
  ['第一份', '从第二份起', [1]],
  ['从第3份开始', '其余', [3, 4]],
  ['前面两份', '剩下的', [1, 2]],
] as const)('相对集合依据分配顺序形成互补子集 · %s，%s', (first, rest, indexes) => {
  const a = first + '保留红球13', b = rest + '排除红球13'
  const text = '帮我做四份，' + a + '，' + b
  const check = (targets: number[]) => {
    const rules = [1, 2, 3, 4].map(i => rule(targets.includes(i) ? 'keep_red' : 'avoid_red', [13], i))
    return reviewPlan(text, ready(rules, rules.map(r => r.kind === 'keep_red' ? a : b), 4), ctx)
  }
  expect(check([...indexes])).toMatchObject({ rows: ctx.history })
  expect(check(indexes.slice(1))).toContain(invalidPlan)
  expect(check([1, 2, 3, 4])).toContain(invalidPlan)
})

it.each(['2单4双', '4双2单', '两单四双'])('形态计数不能中断注序或改变总数 · %s', ratio => {
  const text = '第一套' + ratio + '，第三套保留蓝球09，一共三套'
  const check = (target: number) => reviewPlan(text, ready([rule('odd', [2], target),
    rule('keep_blue', [9], 3)], [ratio, '第三套保留蓝球09'], 3), ctx)
  expect(check(1)).toMatchObject({ rows: ctx.history })
  expect(check(0)).toContain(invalidPlan)
})

it.each([
  ['必须保留红球09', '尽量排除蓝球09'],
  ['红色务必锁住09', '蓝球09最好不要'],
  ['请留下红球09', '优先避开蓝色09'],
  ['一定要带上红号09', '蓝球尽可能别用09'],
])('同号不同色的原意与引用逐项核验 · %s / %s', (red, blue) => {
  const prompt = '麻烦做两份，' + red + '，' + blue
  const good = [rule('keep_red', [9]), rule('avoid_blue', [9], 0, true)]
  const check = (rules: Rule[], evidence = rules.map(() => prompt)) =>
    reviewPlan(prompt, ready(rules, evidence, 2), ctx)
  expect(check(good, [red, blue])).toMatchObject({ rows: ctx.history })
  expect(check(good, [blue, red])).toContain('引用的原话')
  for (const i of [0, 1]) {
    const change = (kind: Rule['kind'], soft = good[i].soft) =>
      check(good.map((r, index) => index === i ? { ...r, kind, soft } : r))
    expect(change(good[i].kind, !good[i].soft)).toContain('必须满足和尽量满足')
    expect(change(i ? 'keep_blue' : 'avoid_red')).toContain('哪些要保留')
    expect(change(i ? 'avoid_red' : 'keep_blue')).toContain('红蓝球号码')
    expect(check([good[i]])).toContain('红蓝球号码')
  }
  for (const extra of [rule('odd', [2]), rule('distinct_blue', []), rule('avoid_red', [9])]) {
    expect(check([...good, extra])).toContain('多出了')
  }
})

it('不熟悉的委婉描述保留供预览，不能掩盖紧邻的明确要求', () => {
  const clauses = ['第一份务必排除红球07', '第二份的蓝球我想跟七号交个朋友']
  const prompt = '请帮我做两份，' + clauses.join('，')
  const rules = [rule('avoid_red', [7], 1), rule('keep_blue', [7], 2)]
  const proposal: Reply = { ...ready(rules, clauses, 2), requests: 2, repair_reason: 'evidence' }
  const check = (next: Rule[]) => reviewPlan(prompt, { ...proposal, spec: { count: 2, rules: next } }, ctx, true)
  expect(check(rules)).toMatchObject({ rows: ctx.history })
  const warning = check([rule('keep_red', [7], 1), rules[1]])
  expect(warning).toContain('DeepSeek 2 次')
  expect(warning).toContain('哪些要排除')
  expect(warning).not.toContain('已纠错')
  expect(reviewPlan(prompt, ready([...rules, rule('odd', [3])], [...clauses, '务必排除红球07'], 2), ctx))
    .toContain('多出了')
})

it('跨注展开、分组和原话顺序均不改变要求，合并后不得引入新条件', () => {
  const red = '每份尽量保留红球08、11', blue = '每份蓝球02或06'
  const prompt = '我想配两份，' + red + '，' + blue
  const good = [rule('keep_red', [8], 1, true), rule('keep_blue', [6, 2]), rule('keep_red', [11], 1, true),
    rule('keep_red', [11, 8], 2, true)]
  const check = (rules: Rule[]) => reviewPlan(prompt, ready(rules,
    rules.map(r => r.kind === 'keep_blue' ? blue : red), 2), ctx)
  expect(check(good)).toMatchObject({ rows: ctx.history })
  expect(check([...good, rule('keep_red', [8])])).toContain('多出了')
  expect(check([...good, rule('keep_blue', [6], 2)])).toContain('多出了')
  expect(check([...good.slice(0, -1), rule('keep_red', [8], 2, true)])).toContain(invalidPlan)
})

it.each([
  ['出一注吧', '蓝号不是03就是06', '红号03别放进去', '红号06就一定得选'],
  ['帮忙来一份', '不是蓝球０３，就是蓝球０６', '红球03不能用', '红球06务必带上'],
  ['给我一组', '蓝球不是 03 号就是 06 号', '排除红球03', '一定要保留红球06'],
])('二选一与纠正旧号走不同路径 · %s %s', (lead, choice, negative, positive) => {
  const clauses = [choice, negative, positive]
  const prompt = [lead, ...clauses].join('，') + '。'
  const rules = [rule('keep_blue', [3, 6]), rule('avoid_red', [3]), rule('keep_red', [6])]
  const check = (rs: Rule[]) => reviewPlan(prompt, ready(rs, clauses), ctx)
  expect(planProblem(prompt)).toBe('')
  expect(check(rules)).toMatchObject({ instruction: { solve: { spec: { rules } } } })
  expect(check([rule('keep_blue', [6, 3]), ...rules.slice(1)])).toMatchObject({ rows: ctx.history })
  expect(check([rule('keep_blue', [6]), ...rules.slice(1)])).toContain(invalidPlan)
  expect(check([rules[0], rule('keep_red', [3]), rules[2]])).toContain(invalidPlan)
  expect(check([rules[0], rules[1], rule('avoid_red', [6])])).toContain(invalidPlan)
  for (const prefix of ['不要外发', '不要用 DeepSeek', '只在本机', '请勿联网']) {
    expect(planProblem(prefix + '，' + prompt)).toContain('本机')
  }
  expect(planProblem('不要选号，' + prompt)).toContain('不选号')
  expect(planProblem('我的生日是5月1日，' + prompt)).toContain('个人信息')
  for (const correction of ['蓝球不是03，是06', '蓝球不是03而是06', '上一注蓝球换成06']) {
    expect(planProblem(correction + '，' + prompt)).toContain('改号')
  }
})

it.each([
  ['三奇三偶', 'odd', 3], ['四个偶数', 'odd', 2], ['两个大号', 'small', 4], ['全偶数', 'odd', 0],
] as const)('数量、互补数量和强度独立核验 · %s', (label, kind, n) => {
  const prompt = '帮我做两份，第一份尽量' + label + '，第二份必须保留蓝球03'
  const check = (first: Rule) => reviewPlan(prompt, ready([first, rule('keep_blue', [3], 2)], [prompt, prompt], 2), ctx)
  expect(check(rule(kind, [n], 1, true))).toMatchObject({ rows: ctx.history })
  expect(check(rule(kind, [n], 1))).toContain('必须满足和尽量满足')
  expect(check(rule(kind, [(n + 1) % 7], 1, true))).toContain('形态')
})

it.each([
  ['想挑两注', '蓝球一注用04一注用12', '随便哪张放哪个'],
  ['给我两份', '蓝号1份选12、1份选04', '任意哪份用哪个'],
  ['做二组', '蓝色一组放04，一组放12', '随意哪组配哪颗'],
])('完整的无序分配不能缩成固定顺序或省略互异 · %s', (lead, pool, order) => {
  const size = '每注红球的小号得有三个', overlap = '两注红色撞号别超两颗'
  const prompt = lead + '。' + size + '。' + pool + '，' + order + '。' + overlap + '。'
  const check = (blue: Rule[]) => reviewPlan(prompt, ready([rule('small', [3]), ...blue, rule('overlap', [2])],
    [size, ...blue.map(() => pool + '，' + order), overlap], 2), ctx)
  expect(planProblem(prompt)).toBe('')
  const both = rule('keep_blue', [4, 12]), different = rule('distinct_blue', [])
  expect(check([both, different])).toMatchObject({ rows: ctx.history })
  expect(check([rule('keep_blue', [12, 4], 1), { ...both, target: 2 }, different])).toMatchObject({ rows: ctx.history })
  for (const wrong of [[both], [both, { ...different, soft: true }], [rule('keep_blue', [4]), different],
    [rule('keep_blue', [4], 1), rule('keep_blue', [12], 2), different], [both, different, rule('keep_blue', [4], 1)],
    [both, different, rule('avoid_blue', [4], 1)]]) {
    expect(check(wrong)).toContain(invalidPlan)
  }
  for (const uncertain of [prompt + '哪张加红球08以后再说', prompt.replace(lead, '想挑三注'),
    prompt.replace('12', '04'), prompt.replace(order, '哪张用哪个我还没想好'),
    prompt.replace(order, '随便哪张放红球13'), prompt.replace(order, order + '之后再定')]) {
    expect(planProblem(uncertain), uncertain).toContain('明确条件适用于哪几注')
  }
})

it.each([
  ['红球只放两个单数', '剩下全双', 'odd', 2],
  ['只选三颗偶数', '其余都是奇数', 'odd', 3],
  ['红球只用四个大号', '剩余全部选小号', 'small', 2],
  ['红球两个小号', '剩下的都用大号', 'small', 2],
] as const)('球数的余量与剩余票的范围独立 · %s', (shape, tail, kind, count) => {
  const prompt = '想试三张，每张' + shape + '，' + tail + '。蓝号都别选01，最好这三张的蓝号都不重，撞上也行。'
  const check = (n: number) => reviewPlan(prompt, ready([rule('avoid_blue', [1]), rule(kind, [n]), rule('distinct_blue', [], 0, true)],
    ['蓝号都别选01', '每张' + shape + '，' + tail, '最好这三张的蓝号都不重，撞上也行'], 3), ctx)
  expect(check(count)).toMatchObject({ rows: ctx.history })
  expect(check(0)).toContain(invalidPlan)
  expect(check(6)).toContain(invalidPlan)
  const text = '给我三张，第一张' + shape + '，剩下两张全偶'
  const original = rule(kind, [count], 1)
  const inspect = (rules: Rule[]) => reviewPlan(text, ready(rules, rules.map(() => text), 3), ctx)
  expect(inspect([original, rule('odd', [0], 2), rule('odd', [0], 3)])).toMatchObject({ rows: ctx.history })
  expect(inspect([original, rule('odd', [0])])).toContain(invalidPlan)
})

it.each(['再来', '然后做', '接着选'])('分段选号仅按明确总计逐段分配 · %s', next => {
  const a = '先来两注，保留红球08', b = next + '一注，排除红球08'
  const text = a + '。' + b + '，共三注。'
  const good = [rule('keep_red', [8], 1), rule('keep_red', [8], 2), rule('avoid_red', [8], 3)]
  const check = (rules: Rule[], line = text, count = 3) =>
    reviewPlan(line, ready(rules, rules.map(r => r.kind === 'avoid_red' ? b : a), count), ctx)
  expect(check(good)).toMatchObject({ rows: ctx.history })
  expect(check([{ ...good[0], target: 0 }, good[2]])).toContain(invalidPlan)
  expect(check([good[0], { ...good[1], target: 3 }, { ...good[2], target: 2 }])).toContain(invalidPlan)
  expect(check(good.slice(0, 2), text, 2)).toContain(invalidPlan)
  expect(check(good, text.replace('，共三注', ''))).toBeTypeOf('string')
  expect(planProblem(text.replace('共三注', '总计四注'))).toContain('未发送')
})

it('后段指代需要原话覆盖先前号码，不能拿阶段的注数作为球号', () => {
  const a = '先配一注，红球保留18和24，蓝球别要04'
  const b = '再来一注，红球不要前面提到的这两个，蓝球就用刚说的04'
  const text = a + '。' + b + '。共两注。'
  const rules = [rule('keep_red', [18, 24], 1), rule('avoid_blue', [4], 1), rule('avoid_red', [18, 24], 2), rule('keep_blue', [4], 2)]
  const check = (quote: string, replacement = rules[2]) =>
    reviewPlan(text, ready([rules[0], rules[1], replacement, rules[3]], [a, a, quote, b], 2), ctx)
  expect(check(a + '。' + b)).toMatchObject({ rows: ctx.history })
  expect(check(b)).toContain(invalidPlan)
  expect(check(a + '。' + b, rule('avoid_red', [1], 2))).toContain(invalidPlan)
  for (const target of [0, 1]) expect(check(a + '。' + b, { ...rules[2], target })).toContain(invalidPlan)
})
