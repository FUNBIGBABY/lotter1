import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { createHistory } from '../domain/picker'
import type { Turn } from './AssistantChat'
import { BatchEditor, PlanChangeActions, PlanChanges } from './PlanChanges'

const picks = [
  { reds: [1, 5, 9, 11, 27, 32], blue: 7 },
  { reds: [3, 8, 9, 18, 21, 24], blue: 4 },
  { reds: [2, 6, 7, 18, 21, 32], blue: 2 },
]
const plan = { set_id: crypto.randomUUID(), ticket_ids: picks.map(() => crypto.randomUUID()),
  revision: 1, parent_revision: null }
const source: Turn = {
  plan, instruction: { action: 'ask', label: '生成三注', draft: createHistory().present },
  ticket: null, tickets: picks, version: 1, range: '近 10 期', answer: '', simulated: false,
}
const tickets = [picks[0], { ...picks[1], blue: 9 }, picks[2]]
const newer = { ...source, plan: { ...plan, revision: 3, parent_revision: 1 }, tickets }
const noop = () => {}
const props = { group: 2, source, tickets, busy: false, onConfirm: noop, onCancel: noop }
const text = (html: string) => html.replace(/<[^>]+>/g, '')

it('手动编辑可选三注和同注七颗球，蓝球候选排除原号，默认自动选择', () => {
  const card = renderToStaticMarkup(createElement(BatchEditor, { turn: source, onCancel: noop, onPreview: noop }))
  const [position, ball, replacement] = card.match(/<select.*?<\/select>/g)!
  expect(position).toContain('aria-label="要改的注"')
  expect(position.match(/<option/g)).toHaveLength(3)
  expect(ball).toContain('aria-label="要换的球"')
  expect(ball.match(/<option/g)).toHaveLength(7)
  expect(ball).toContain('value="red-5">红球 05')
  expect(ball).toContain('value="blue" selected="">蓝球 07')
  expect(replacement).toContain('aria-label="新号码"')
  expect(replacement).toContain('value="" selected="">自动选择')
  expect(replacement).not.toContain('value="7"')
  expect(replacement.match(/<option/g)).toHaveLength(16)
  expect(card).toContain('预览改号')
  expect(card).not.toContain('确认生成新版本')
})

it('改号前标出注号、同色球和未变注数，展开可见所有注及改前改后', () => {
  const card = renderToStaticMarkup(createElement(PlanChanges, { ...props, mode: 'edit' }))
  for (const label of ['修改预览', '本机免费', '第 2 组 · 第 1 版', '第 2 注', '蓝球 04 → 09', '其他 2 注不变',
    '查看全部 3 注', '第 3 注 · 未变', '修改后', '取消', '确认生成新版本']) expect(text(card)).toContain(label)
  expect(card.match(/class="ball red"/g)).toHaveLength(24)
  expect(card.match(/class="ball blue"/g)).toHaveLength(4)
})

it('两个版本红球排序变化只报告换出的球。相同版本只读对比无编辑操作', () => {
  const changed = [{ reds: [5, 9, 11, 27, 32, 33], blue: 7 }, tickets[1], tickets[2]]
  const compare = (set: typeof picks) => text(renderToStaticMarkup(createElement(PlanChanges,
    { ...props, mode: 'compare', tickets: set, target: { ...newer, tickets: set } })))
  const card = compare(changed)
  for (const label of ['第 1 版 与 第 3 版', '红球 01 → 33', '蓝球 04 → 09', '其他 1 注不变', '收起对比']) {
    expect(card).toContain(label)
  }
  expect(card).not.toContain('确认生成新版本')
  expect(compare(picks)).toContain('3 注号码完全相同')
})

it('撤销从当前指向原版，提交中按钮禁用', () => {
  const card = renderToStaticMarkup(createElement(PlanChanges,
    { ...props, mode: 'undo', source: newer, target: source, tickets: picks, busy: true }))
  expect(text(card)).toContain('第 3 版 恢复到第 1 版')
  expect(text(card)).toContain('蓝球 09 → 04')
  expect(card.match(/disabled=""/g)).toHaveLength(2)
})

it('多注卡片按父版本和可编辑状态提供对应按钮', () => {
  const actions = (turn: Turn, editable: boolean) => text(renderToStaticMarkup(createElement(PlanChangeActions,
    { turn, busy: false, editable, onAction: noop })))
  expect(actions(source, true)).toBe('改这一组')
  expect(actions(newer, true)).toBe('改这一组撤销这次修改对比上一版')
  expect(actions(newer, false)).toBe('对比上一版')
  expect(actions(source, false)).toBe('')
  expect(actions({ ...source, tickets: undefined }, true)).toBe('')
})
