import { afterEach, describe, expect, it, vi } from 'vitest'
import type { components } from './api.generated'
import { checkSheetWindow, IssueWriteError } from './drawApi'
import type { DrawDataset } from './draws'

type State = components['schemas']['State']
const issue: components['schemas']['Issue'] = {
  code: '2025002', draw_date: '2025-01-05', previous_code: '2025001', gap_before: false,
  schedule_state: 'verified', selection_from: '2025-01-02T18:00:00+08:00',
  cutoff_at: '2025-01-05T18:00:00+08:00', result_state: 'pending', reds: [], blue: null, version: null,
}
const state: State = {
  source: 'snapshot', generation: 3, server_now: '2025-01-05T17:59:59+08:00',
  current_issue: issue, pending_issues: [], latest_draw: null,
  history_count: 0, history_from: null, history_to: null, request_id: 'a4c06929-f38a-4b25-9991-20bc32722aa0',
}
const data: DrawDataset = {
  source: state.source, generation: state.generation, serverNow: issue.selection_from,
  next: { code: issue.code, date: issue.draw_date, previousCode: issue.previous_code, reds: [], blue: null },
  latest: null, history: [],
}

// The server reports exactly one second remaining. Network and transaction delays
// must consume the same interval, independent of the device's wall clock.
function respond(changes: Partial<State> = {}, delay = 0) {
  let now = 4500
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  vi.stubGlobal('fetch', vi.fn(async () => {
    now += delay
    return Response.json({ ...state, ...changes })
  }))
  return (elapsed: number) => { now += elapsed }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('确认号码单前核实当期', () => {
  it('同一期新版本可写，含请求与事务等待在内到达截止毫秒立即拒绝', async () => {
    const advance = respond({ generation: 4 }, 600)
    const guard = await checkSheetWindow(data)
    expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/v1/state',
      { cache: 'no-store', credentials: 'omit', redirect: 'error', signal: expect.any(AbortSignal) })
    advance(399)
    expect(guard).not.toThrow()
    advance(1)
    expect(guard).toThrow(IssueWriteError)
    expect(guard).toThrow('已到本期截止时间')
  })

  it('仅请求延迟就已跨过截止时间时，首次写入也被阻止', async () => {
    respond({}, 1001)
    const guard = await checkSheetWindow(data)
    expect(guard).toThrow(IssueWriteError)
  })

  it('在开放时刻可以写入，模拟样本时钟不随本机等待前进', async () => {
    const advance = respond({ source: 'sample', server_now: issue.selection_from! })
    const guard = await checkSheetWindow({ ...data, source: 'sample' })
    advance(7 * 24 * 60 * 60 * 1000)
    expect(guard).not.toThrow()
  })

  it.each<[string, Partial<State>]>([
    ['无当期', { current_issue: null }],
    ['期号变化', { current_issue: { ...issue, code: '2025003' } }],
    ['开奖日变化', { current_issue: { ...issue, draw_date: '2025-01-07' } }],
    ['来源变化', { source: 'sample' }],
    ['版本回退', { generation: 2 }],
  ])('%s 时不能把原号码单提交到新窗口', async (_, changes) => {
    respond(changes)
    await expect(checkSheetWindow(data)).rejects.toThrow('期次安排已变化')
  })

  it.each<[string, Partial<State>]>([
    ['尚未开放', { server_now: '2025-01-02T17:59:59.999+08:00' }],
    ['恰好截止', { server_now: '2025-01-05T10:00:00Z' }],
    ['服务端时钟缺少时区', { server_now: '2025-01-05T17:59:59' }],
    ['缺少截止时间', { current_issue: { ...issue, cutoff_at: null } }],
    ['期次暂停', { current_issue: { ...issue, schedule_state: 'suspended' } }],
    ['结果核验中', { current_issue: { ...issue, result_state: 'review' } }],
  ])('%s 时拒绝写入', async (_, changes) => {
    respond(changes)
    await expect(checkSheetWindow(data)).rejects.toThrow(IssueWriteError)
  })
})
