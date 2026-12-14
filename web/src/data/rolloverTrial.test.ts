import { expect, it } from 'vitest'
import { events } from '../../../fixtures/preview-clock'
import { advance, stage, trialRequest } from './rolloverTrial'

function readStage() {
  const state = trialRequest('/api/v1/state')
  const history = trialRequest('/api/v1/draws?')
  if (!('history_count' in state) || !('draws' in history)) throw new Error('演练接口返回类型错误')
  expect(history.generation).toBe(state.generation)
  expect(history.current_code).toBe(state.current_issue?.code)
  expect(history.draws.length).toBe(state.history_count)
  return { state, draws: history.draws }
}

it('模拟公布和更正只更新目标期的号码版本和核验时间，重复读取不再推进版本', () => {
  expect(stage()).toMatchObject({ label: '模拟截止', canUpdateResult: false, example: { blue: 8 } })
  const before = readStage()
  expect(before.state.current_issue?.code).toBe('2026142')
  advance()
  expect(stage()).toEqual({ label: '模拟开奖', example: undefined, canUpdateResult: true })
  const waiting = readStage()
  expect(waiting.state.generation).toBe(before.state.generation)
  expect(waiting.draws.slice(0, -1)).toEqual(before.draws)
  expect(waiting.draws.at(-1)).toMatchObject({
    code: '2026142', version: null, result_checked_at: null, reds: [], blue: null,
  })

  for (const [time, version, blue] of [[events.delayedPublication, 1, 8], [events.correction, 2, 9]]) {
    advance()
    expect(stage().label).toBe(version === 1 ? '模拟更正' : '重新演练')
    expect(stage().canUpdateResult).toBe(version === 1)
    const { state, draws } = readStage()
    expect(state.generation).toBe(version + 1)
    expect(state.current_issue).toEqual(waiting.state.current_issue)
    expect(draws.slice(0, -1)).toEqual(before.draws)
    expect(state.latest_draw).toEqual(draws.at(-1))
    expect(state.latest_draw).toMatchObject({
      code: '2026142', version, result_checked_at: new Date(time).toISOString(),
      reds: [1, 3, 5, 15, 21, 22], blue,
    })
    expect(readStage().draws).toEqual(draws)
  }
})
