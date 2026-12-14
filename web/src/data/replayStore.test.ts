import { expect, it } from 'vitest'
import type { Mark } from '../domain/marks'
import { createHistory } from '../domain/picker'
import type { ReplayWindow } from './replayApi'
import { decodeReplay, readReplay, writeReplay, type ReplayProgress, type ReplaySave } from './replayStore'

// Codes preserve the archive's order, not the order of their numeric values.
const data: ReplayWindow = {
  source: 'snapshot', generation: 3, serverNow: '2026-01-06T23:00:00+08:00',
  target: { code: '02', date: '2026-01-06', previousCode: '01', reds: [], blue: null },
  history: [
    { code: '90', date: '2026-01-01', previousCode: null, reds: [1, 2, 3, 4, 5, 6], blue: 3 },
    { code: '01', date: '2026-01-04', previousCode: '90', reds: [7, 8, 9, 10, 11, 12], blue: 5 },
  ],
}
const circle: Mark = { id: 'z', kind: 'circle', a: { code: '90', color: 'red', n: 5 } }
const line: Mark = { id: 'a', kind: 'line', a: circle.a, b: { code: '02', color: 'blue', n: 16 } }
const draft = {
  ...createHistory({ reds: [5, 9], blue: null }).present,
  locked: { reds: [5], blue: null }, excluded: { reds: [7], blues: [10] },
}
const progress: ReplayProgress = {
  draft, marks: [circle, line], startCode: '90', endCode: '01', connected: false, revealed: false,
}
const row: ReplaySave = {
  ...progress, source: 'snapshot', code: '02', date: '2026-01-06', id: 'replay', version: 3,
  updatedAt: 100, schemaVersion: 1,
}

it('按原期次顺序恢复试选和图层，范围外的标记仍可保留', () => {
  expect(decodeReplay(data, undefined)).toBeNull()
  expect(decodeReplay(data, row)).toEqual(row)
  const changed = { ...row, startCode: '01', revealed: true }
  expect(decodeReplay({ ...data, generation: 4 }, changed)).toEqual(changed)
})

it('首期允许没有选球和范围的揭晓进度，其他期不可省略范围', () => {
  const first = { ...data, target: { ...data.target, previousCode: null }, history: [] }
  const empty = { ...row, draft: createHistory().present, marks: [], startCode: null, endCode: null, revealed: true }
  expect(decodeReplay(first, empty)).toEqual(empty)
  expect(() => decodeReplay(first, { ...empty, endCode: '01' })).toThrow()
  expect(() => decodeReplay(data, empty)).toThrow()
})

it('拒绝串期、跨来源、过期格式和损坏的保存元数据', () => {
  for (const fields of [
    { source: 'sample' }, { code: '01' }, { date: '2026-01-04' }, { id: ' ' }, { version: 0 },
    { version: 1.5 }, { schemaVersion: 2 }, { updatedAt: NaN }, { updatedAt: -1 },
  ]) {
    expect(() => decodeReplay(data, { ...row, ...fields } as ReplaySave)).toThrow('回放记录无效')
  }
})

it('拒绝倒置或越界的范围、未来期端点、重名图层和非法选球规则', async () => {
  for (const fields of [
    { endCode: '02' }, { startCode: '01', endCode: '90' }, { startCode: null }, { startCode: '99' },
    { marks: [line, line] }, { marks: [{ ...line, b: { ...line.b, code: '03' } }] },
    { marks: [{ ...circle, a: { ...circle.a, n: 34 } }] },
    { draft: { ...draft, locked: { reds: [4], blue: null } } },
    { draft: { ...draft, origin: 'ai' } },
    { draft: { ...draft, excluded: { reds: [5], blues: [] } } },
    { draft: { ...draft, pick: { reds: [5, 5], blue: 16 } } },
    { draft: { ...draft, pick: { reds: [5], blue: 17 } } },
    { connected: null }, { revealed: 1 },
  ]) {
    expect(() => decodeReplay(data, { ...row, ...fields } as ReplaySave)).toThrow()
    await expect(writeReplay(data, { ...progress, ...fields } as ReplayProgress, 3)).rejects.toThrow('回放记录无效')
  }
})

it('已揭晓也不保存答案，禁止把整包历史或下一期信息藏进回放记录', async () => {
  for (const fields of [
    { answer: data.history[1] }, { history: data.history }, { next: data.target },
    { draft: { ...draft, pick: { ...draft.pick, result: data.history[0] } } },
    { marks: [{ ...line, b: { ...line.b, result: data.history[0] } }] },
  ]) {
    const changed = { ...progress, revealed: true, ...fields }
    expect(() => decodeReplay(data, { ...row, ...changed })).toThrow('回放记录无效')
    await expect(writeReplay(data, changed, 3)).rejects.toThrow('回放记录无效')
  }
})

it('写入前验证版本、期号和日期，存储不可用时明确失败', async () => {
  await expect(writeReplay(data, progress, -1)).rejects.toThrow('回放记录无效')
  await expect(readReplay({ ...data, target: { ...data.target, code: 'A' } })).rejects.toThrow('回放记录无效')
  await expect(readReplay({ ...data, target: { ...data.target, date: '2026-02-30' } })).rejects.toThrow('回放记录无效')
  await expect(readReplay(data)).rejects.toThrow('不支持本机存储')
  await expect(writeReplay(data, progress, 0)).rejects.toThrow('不支持本机存储')
})
