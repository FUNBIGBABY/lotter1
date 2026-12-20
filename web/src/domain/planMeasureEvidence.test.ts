import { expect, it } from 'vitest'
import { quotedMeasure } from './planMeasures'

type Kind = Parameters<typeof quotedMeasure>[0]['kind']

it.each<[string, Kind, number[], number[]]>([
  ['红球的和值不能小于80', 'sum', [80, 183], [60, 183]],
  ['红球和值必须等于98', 'sum', [98, 98], [97, 99]],
  ['跨度低于21', 'span', [5, 20], [5, 21]],
  ['极差不得高于18', 'span', [5, 18], [5, 17]],
  ['每注红球连号最多两个', 'run', [2], [4]],
  ['每注红球不要有三颗挨着', 'run', [2], [3]],
  ['奇偶比例必须四比二', 'odd', [4], [2]],
  ['双单比为2:1', 'odd', [2], [4]],
  ['小大比为1:2', 'small', [2], [4]],
])('核对原话中的数量、顺序和边界 · %s', (text, kind, correct, wrong) => {
  const rule = { kind, target: 0, soft: false, values: correct }
  expect(quotedMeasure(rule, text)).toBe(true)
  expect(quotedMeasure({ ...rule, values: wrong }, text)).toBe(false)
})

it.each(['和值为103左右', '避免和值为90', '和值为90,和值为100'])('不能确认唯一要求时不擅自指定 · %s', text => {
  expect(quotedMeasure({ kind: 'sum', target: 0, soft: false, values: [80, 120] }, text)).toBe(true)
})
