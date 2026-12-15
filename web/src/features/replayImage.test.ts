import { expect, it, vi } from 'vitest'
import type { Draw } from '../domain/draw'
import { renderReplay, replayDescription, replayImage } from './replayImage'
import { renderNumbers } from './sheetImage'

vi.mock('./sheetImage', () => ({ renderNumbers: vi.fn() }))

const target: Draw = {
  code: '2026142', previousCode: '2026141', date: '2026-12-10',
  resultState: 'pending', reds: [], blue: null,
}
const result: Draw = {
  ...target, resultState: 'verified', reds: [1, 2, 7, 14, 21, 27], blue: 6, resultVersion: 2,
}
const ticket = { reds: [2, 6, 9, 13, 23, 27], blue: 6 }
const source = 'snapshot'

it('A13 揭晓前的回放图只取试选副本，目标、草稿或个人元数据都不能提供答案', () => {
  const selection = { ...ticket, reds: [...ticket.reds], origin: 'manual', user: 'guest@example.test' }
  const page = replayImage({ target: result, ticket: selection, source, result: null })
  selection.reds[0] = 1
  expect(page).toStrictEqual({
    code: target.code, date: target.date, trial: ticket, answer: null, hits: null, source,
    filename: '号码.png',
  })
  expect(replayDescription(page)).toMatch(/历史回放.*2026142.*我的试选.*02 06 09 13 23 27.*蓝球 06/)
  expect(replayDescription(page)).not.toMatch(/拾彩|开奖号码|命中|guest@/)
})

it('揭晓后区分红蓝同号，仅在预览说明中标明演示来源', () => {
  const page = replayImage({ target, ticket, source: 'sample', result })
  expect(page.filename).toBe('号码.png')
  expect(page.answer).toStrictEqual({ reds: result.reds, blue: result.blue })
  expect(page.hits).toEqual({ reds: [2, 27], blue: true })
  expect(replayDescription(page)).toMatch(/演示数据.*开奖号码.*01 02 07 14 21 27.*我的试选.*命中 2 红 1 蓝/)
})

it('回放发布包不接受样本生成图片', () => {
  vi.stubEnv('MODE', 'guest')
  try {
    expect(() => replayImage({ target, ticket, source: 'sample', result })).toThrow('回放期次无效')
  } finally {
    vi.unstubAllEnvs()
  }
})

it('未试选也可保存揭晓号码，不能虚构试选或命中', () => {
  const page = replayImage({ target, ticket: null, source, result })
  expect(page.filename).toBe('号码.png')
  expect(page.trial).toBeNull()
  expect(page.hits).toBeNull()
  expect(replayDescription(page)).toContain('开奖号码')
  expect(replayDescription(page)).not.toMatch(/演示|我的试选|命中/)
})

it('回放导出只传号码，揭晓后开奖号码在试选上方，不含期次、来源、命中或账号信息', async () => {
  const trial = { ...ticket, origin: 'manual', user: 'guest@example.test' }
  const answer = { reds: result.reds, blue: result.blue }
  await renderReplay(replayImage({ target, ticket: trial, source, result: null }))
  await renderReplay(replayImage({ target, ticket: trial, source: 'sample', result }))
  await renderReplay(replayImage({ target, ticket: null, source, result }))
  expect(vi.mocked(renderNumbers).mock.calls).toStrictEqual([
    [[ticket]], [[answer, ticket]], [[answer]],
  ])
})

it('空记录、非法选号、错期和待核验号码不能输出', () => {
  const input = { target, ticket, source: 'snapshot', result } as const
  expect(() => replayImage({ ...input, ticket: null, result: null })).toThrow('完整一注')
  expect(() => replayImage({ ...input, ticket: { ...ticket, reds: [2] } })).toThrow('试选号码无效')
  for (const invalid of [{ ...target, code: '1/2' }, { ...target, date: '2026-02-29' }]) {
    expect(() => replayImage({ ...input, target: invalid })).toThrow('回放期次无效')
  }
  for (const row of [
    { ...result, code: '2026143' }, { ...result, date: '2026-12-13' },
    { ...result, resultState: 'review' as const }, { ...result, blue: 17 },
  ]) {
    expect(() => replayImage({ ...input, result: row })).toThrow('回放结果与目标期不符')
  }
})
