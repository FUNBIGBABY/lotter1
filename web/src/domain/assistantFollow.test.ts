import { expect, it } from 'vitest'
import { followQuestion, describeEdit, isBallEdit, matchesEdit, referenceCounts, validReference, type Reference } from './assistantFollow'
import { questionHistory } from './assistantQuestion'
import type { Draw } from './draw'
import { createHistory } from './picker'

const draft = createHistory().present
const ticket = { reds: [1, 2, 3, 4, 5, 6], blue: 1 }
const next = { reds: [1, 2, 4, 5, 6, 9], blue: 1 }
const first: Reference = {
  token: 'a'.repeat(64), issue: '2026142', generation: 3, from_issue: '2026132', to_issue: '2026141',
  candidate: ticket, answer: '这注号码奇偶均衡。',
}
const analysis = { ...first, candidate: null, answer: '红球 03 出现次数较少。', token: 'b'.repeat(64) }
const recent = [first, analysis]
const edit = { color: 'red' as const, remove: 3, replace_with: 9 }

it('引用号码的红蓝次数独立取自当前问题的核实统计，含零次和同号球', () => {
  const counts = { sample_size: 10, red_counts: [1, 0, 3, 2, 1, 4], blue_counts: [5] }
  expect(referenceCounts(ticket, counts)).toEqual([
    { label: '红01', count: 1 }, { label: '红02', count: 0 }, { label: '红03', count: 3 },
    { label: '红04', count: 2 }, { label: '红05', count: 1 }, { label: '红06', count: 4 },
    { label: '蓝01', count: 5 },
  ])
})

it('只引用一条，普通提问独立，紧接的解释与上一注适用不同上文', () => {
  expect(followQuestion('根据最近十期的走势帮我选一注', draft, recent)).toBeUndefined()
  expect(followQuestion('为什么最近5期的频次不能预测下一期？', draft, recent)).toBeUndefined()
  expect(followQuestion('刚才的回答再详细解释一下', draft, recent)).toEqual({ reference: analysis })
  expect(followQuestion('为什么刚才选了红球03？', draft, recent)).toEqual({ reference: first })
  expect(followQuestion('为什么选这个号码？', draft, recent)).toEqual({ reference: first })
  expect(followQuestion('再详细解释一下', draft, recent)).toEqual({ reference: analysis })
  expect(followQuestion('为什么呢？', draft, recent, first)).toEqual({ reference: first })
  expect(followQuestion('继续解释', draft, [])).toContain('没有可引用的回答')
  expect(followQuestion('上一注选了什么？', draft, [analysis])).toContain('没有可引用的候选号')
})

it.each(['把上一注的红球03换成09，其他保持不变', '把 ０３ 改为 ０９', '基于近 10 期把红球 3 替换为 9'])(
  '指定换红球，保留蓝球和其他五个红球 %s', question => {
    expect(followQuestion(question, draft, recent)).toEqual({ reference: first, edit })
    expect(describeEdit(edit)).toBe('红球 03 换成 09，其余号码不变。')
    expect(matchesEdit(ticket, edit, next)).toBe(true)
    for (const changed of [ticket, null, { ...next, blue: 2 }, { ...next, reds: [1, 2, 4, 5, 6, 8] },
      { ...next, reds: [1, 2, 4, 5, 7, 9] }]) {
      expect(matchesEdit(ticket, edit, changed)).toBe(false)
    }
  })

it('自动换号与连续指定替换始终使用最近候选，手动引用可选更早的一注', () => {
  expect(followQuestion('我不喜欢03，帮我换一个，其他号码保持不变', draft, recent))
    .toEqual({ reference: first, edit: { color: 'red', remove: 3 } })
  const another = { ...first, candidate: next, token: 'c'.repeat(64) }
  const blue = { color: 'blue' as const, remove: 1, replace_with: 7 }
  expect(followQuestion('把刚才的蓝球换成07，其他不变', draft, [...recent, another]))
    .toEqual({ reference: another, edit: blue })
  expect(followQuestion('换个蓝球，红球不动', draft, [...recent, another], first))
    .toEqual({ reference: first, edit: { color: 'blue', remove: 1 } })
  expect(followQuestion('保留红球，蓝球换成07', draft, recent)).toEqual({ reference: first, edit: blue })
  expect(followQuestion('不要03', draft, recent, first)).toEqual({ reference: first, edit: { color: 'red', remove: 3 } })
  expect(matchesEdit(next, blue, { ...next, blue: 7 })).toBe(true)
  expect(matchesEdit(next, blue, { ...ticket, blue: 7 })).toBe(false)
})

it.each(['红球别动，蓝球改成09', '红球不要动，蓝球改成９', '别动红球，蓝球换成09',
  '红球都别改，蓝球换成09', '看看 20 期走势，红球别动，蓝球改成 09'])(
  'AI01 不动红球与只改蓝球是同一条单球指令 %s', text => {
    const result = { reference: first, edit: { color: 'blue', remove: 1, replace_with: 9 } }
    expect(followQuestion(text, draft, recent)).toEqual(result)
    expect(followQuestion(text, draft, [])).toContain('没有可引用的候选号')
    expect(followQuestion(text, { ...draft, excluded: { reds: [], blues: [9] } }, recent)).toContain('已排除')
  })

it('指定保留的球色不能被隐式换掉', () => {
  expect(followQuestion('蓝球别动，红球03换成09', draft, recent)).toEqual({ reference: first, edit })
  expect(followQuestion('红球别动，把03换成09', draft, recent)).toContain('被要求保留')
  expect(followQuestion('不要动蓝球，蓝球改成09', draft, recent)).toContain('被要求保留')
  expect(followQuestion('蓝球别换成09', draft, recent)).toContain('请明确')
  expect(followQuestion('保留红球03，蓝球改成09', draft, recent)).toContain('每次请改一颗球')
})

const original = { reds: [3, 8, 14, 20, 25, 31], blue: 6 }
const trial = { ...first, candidate: original }
const correction = { color: 'red' as const, remove: 8, replace_with: 18 }

it.each(['我说错了，红球不是08，是18，别的都不变', '不是08是18', '不是红球08，而是红球18',
  '红球 ０８ 应该是 １８', '红球08号应为18号，保留其他球', '我说错了，把红球08改成18，其他不变',
  '红球不是08，换成18，其余五个红球保持不变', '不是08，改为18，其他红球都别改',
  '按近 20 期，红球不是 08，应该是 18，其他6个球都不要动'])('口语纠错只改指明的一颗红球 %s', text => {
  expect(isBallEdit(text)).toBe(true)
  expect(followQuestion(text, draft, [first, trial, analysis])).toEqual({ reference: trial, edit: correction })
  expect(followQuestion(text, draft, [first, analysis], trial)).toEqual({ reference: trial, edit: correction })
  expect(followQuestion(text, draft, [trial], analysis)).toContain('没有可引用的候选号')
  expect(followQuestion(text, draft, [])).toContain('没有可引用的候选号')
})

it('复现实测第 27 次的纠错，拦住整注重选或偷换蓝球', () => {
  const corrected = { reds: [3, 14, 18, 20, 25, 31], blue: 6 }
  expect(matchesEdit(original, correction, corrected)).toBe(true)
  expect(matchesEdit(original, correction, { ...corrected, blue: 5 })).toBe(false)
  expect(matchesEdit(original, correction, { reds: [6, 9, 12, 16, 18, 27], blue: 5 })).toBe(false)
  expect(describeEdit(correction)).toBe('红球 08 换成 18，其余号码不变。')
})

it('新旧号码同属蓝球，未指定替换值时允许只换一球', () => {
  const ref = { ...first, candidate: { ...original, blue: 8 } }
  for (const text of ['蓝球不是08是09', '蓝球应该是09，红球不变', '只换蓝球，把08改为09，红球不动']) {
    expect(followQuestion(text, draft, [ref])).toEqual({
      reference: ref, edit: { color: 'blue', remove: 8, replace_with: 9 },
    })
  }
  for (const text of ['只换蓝球', '能不能换个蓝球？', '只改蓝球，保留其他球']) {
    expect(followQuestion(text, draft, [ref])).toEqual({ reference: ref, edit: { color: 'blue', remove: 8 } })
  }
  expect(followQuestion('把红球05换掉吧，其他号码都不要动', draft, recent))
    .toEqual({ reference: first, edit: { color: 'red', remove: 5 } })
})

it('纠错时不绕开球色歧义、旧球、重复、锁定和排除检查', () => {
  expect(followQuestion('不是01，是09', draft, recent)).toContain('注明红球或蓝球')
  expect(followQuestion('不是01，是09', draft, [trial])).toContain('没有这颗球')
  expect(followQuestion('蓝球不是06，是18', draft, [trial])).toContain('蓝球范围')
  expect(followQuestion('红球08应该是14', draft, [trial])).toContain('重复')
  expect(followQuestion('红球别动，不是08是18', draft, [trial])).toContain('被要求保留')
  expect(followQuestion('不是08是18', { locked: { reds: [8], blue: null }, excluded: draft.excluded }, [trial]))
    .toContain('锁定')
  expect(followQuestion('不是08是18', { locked: draft.locked, excluded: { reds: [18], blues: [] } }, [trial]))
    .toContain('排除')
})

it.each(['红球不是08', '我说错了，红球08', '不是08，应该是', '不是08，是18还是19', '不是红球08，是蓝球09',
  '我说错了，红球不是08是18，蓝球不是06是04', '红球08应该是-18', '红球08应该是1.8', '红球08应该是1 8',
  '红球08应该是018', '我不想换掉红球08', '不要把红球08换成18', '不是让你把红球08换成18', '蓝球别改成09'])(
  '不确定、否定和多球更改留在本机澄清 %s', text => {
    expect(typeof followQuestion(text, draft, [trial])).toBe('string')
  })

it.each(['近20期红球08是不是开了3次？', '红球是不是08？', '蓝球08应该是4次吧', '不是10期，是20期',
  '我说错了，改成近30期', '红球08的遗漏应该是18', '红球08不是热号吗', '请给我一注，红球08必须有'])(
  '普通问题和统计数字不触发改球 %s', text => {
    expect(isBallEdit(text)).toBe(false)
    expect(followQuestion(text, draft, [trial])).toBeUndefined()
  })

it('同色备选不隐式引用上注，明确纠错和旧注指代仍保留', () => {
  for (const line of ['蓝球不是04就是09', '不是蓝号04，就是蓝号09', '红号不是08就是18']) {
    expect(isBallEdit(line)).toBe(false)
    expect(followQuestion(line, draft, [trial])).toBeUndefined()
    expect(isBallEdit('上一注' + line)).toBe(true)
    expect(isBallEdit('我说错了，' + line)).toBe(true)
  }
  expect(isBallEdit('蓝球不是04就是红球09')).toBe(true)
  expect(isBallEdit('蓝号不是04就是')).toBe(true)
})

it.each([
  ['把01换成08', '注明红球或蓝球'], ['把红球08换成12', '没有这颗球'],
  ['红球03换成02', '重复'], ['蓝球换成17', '蓝球范围'], ['红球03换成00', '红球范围'],
  ['换掉红球03和05', '每次请改一颗球'], ['红球换成09', '每次请改一颗球'],
  ['把红球03换成蓝球04', '每次请改一颗球'],
])('换号存在歧义或不合法时不生成请求 %s', (text, problem) => {
  expect(followQuestion(text, draft, recent)).toContain(problem)
})

it.each([
  { locked: { reds: [3], blue: null } }, { locked: { reds: [8], blue: null } },
  { locked: { reds: [], blue: 5 } }, { excluded: { reds: [2], blues: [] } },
  { excluded: { reds: [9], blues: [] } }, { excluded: { reds: [], blues: [1] } },
])('保留其他 6 球时不能违反任一现有约束 %#', change => {
  expect(followQuestion('红球03换成09', { ...draft, ...change }, recent)).toMatch(/锁定|排除/)
})

it('默认按引用的可见原范围重建，指定近 N 期时按新窗口，范围缩小不静默截断', () => {
  const history: Draw[] = Array.from({ length: 14 }, (_, i) => ({
    code: String(2026128 + i), date: '2026-11-20', previousCode: null, resultState: 'verified',
    reds: [1, 2, 3, 4, 5, 6], blue: 7,
  }))
  expect(questionHistory('刚才你为什么这样说？', history, first)).toEqual(history.slice(-10))
  expect(questionHistory('按近三期看看呢？', history, first)).toEqual(history.slice(-3))
  expect(questionHistory('上一注呢？', history.slice(-5), first)).toContain('不包含引用')
})

it('签发的摘录须来自当前期、版本，不能夹带未展示字段', () => {
  const valid = (ref: Reference) => validReference(ref, first.issue, first.generation)
  expect(valid(first)).toBe(true)
  for (const override of [{ token: 'bad' }, { generation: 4 }, { issue: '2026143' }, { answer: '密钥' },
    { answer: '答'.repeat(97) }, { candidate: { ...ticket, blue: 0 } }, { candidate: { ...ticket, action: 'save' } },
    { message: 'previous' }]) expect(valid({ ...first, ...override })).toBe(false)
})
