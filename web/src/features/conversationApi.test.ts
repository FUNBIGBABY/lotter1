import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { accountQuota, deleteConversation, listConversations, openConversation, sendTurn } from './conversationApi'
import { AccountError } from '../data/accountRequest'
import { MemoryError, readMemory, revokeTemporary, temporaryMemory, writeMemory, type Memory } from './preferenceApi'

const csrf = 'd'.repeat(64)
const item = { id: crypto.randomUUID(), title: '第 2026142 期 · 另选一组', version: 1, updated_at: '2026-12-14T08:00:00Z' }
const controller = new AbortController()
const signal = controller.signal
const context = {
  issue: '2026142', generation: 1, from_issue: '2026132', to_issue: '2026141',
  action: 'complete' as const, draft_version: 1,
}
const input = {
  ...context, variant: 0, message: '不应上传生日 2001-08-16', draft: {
    pick: { reds: [1, 2], blue: null }, locked: { reds: [1], blue: null }, excluded: { reds: [9], blues: [8] },
  },
}
const candidate = { reds: [1, 2, 3, 4, 5, 6], blue: 1 }
const statistics = {
  sample_size: 1, red_counts: Array.from({ length: 33 }, (_, i) => Number(i < 6)),
  blue_counts: [1, ...Array(15).fill(0)],
}
const result = { ...context, source: 'sample', simulated: true, candidate, statistics, explanation: '不可直接展示' }
const turn = { suggestion: { ...input, message: '' }, result, version: 1, label: '保留已选并补齐' }
const detail = { conversation: item, turns: [turn], next_before: null }
const mock = vi.fn<typeof fetch>()
function reply(data: object, status = 200) {
  const id = crypto.randomUUID()
  return Response.json({ request_id: id, ...data }, { status, headers: { 'X-Request-ID': id, 'Cache-Control': 'no-store' } })
}
beforeEach(() => {
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('fetch', mock.mockReset())
})
afterEach(() => vi.unstubAllGlobals())

const keep = { color: 'red', num: 2, choice: 'keep' } as const
const avoid = { color: 'blue', num: 1, choice: 'exclude' } as const
const memory: Memory = { enabled: true, version: 4, items: [keep, avoid] }
const usage = { version: 4, applied: [keep], skipped: [avoid] }
const ordinary = { temporary: false, current: null }
const temporary = { temporary: true, current: null }

const two = [candidate, { ...candidate, blue: 2 }]
const pair = {
  ...turn, suggestion: { ...turn.suggestion, count: 2 },
  result: { ...result, candidate: null, candidates: two },
}

it('整组按原顺序恢复，约束与偏好逐注复查，允许相同红球搭配不同蓝球', async () => {
  mock.mockResolvedValueOnce(reply({ ...detail, turns: [{ ...pair, memory: usage }] }))
  const { archived } = await openConversation(csrf, item, signal)
  expect(archived[0]).toMatchObject({ ticket: null, tickets: two, instruction: { count: 2 } })
  expect(archived[0].memory).toContain('保留红球 02')
})

it.each([
  { candidate }, { candidates: null }, { candidates: two.slice(1) }, { candidates: [...two, { ...candidate, blue: 3 }] },
  { candidates: [candidate, candidate] }, { candidates: [candidate, { ...candidate, blue: 8 }] },
  { candidates: [candidate, { reds: [1, 3, 4, 5, 6, 7], blue: 3 }] },
  { candidates: [candidate, { ...candidate, save: true }] }, { reference: {} },
])('多注历史存在缺注、重复、违规或额外操作时拒绝整组 %j', async changes => {
  mock.mockResolvedValueOnce(reply({ ...detail, turns: [{ ...pair, result: { ...pair.result, ...changes } }] }))
  await expect(openConversation(csrf, item, signal)).rejects.toThrow()
})

it('单注历史不得附带多注，偏好冲突即使只在最后一注也不可使用', async () => {
  const excludesSecond = { ...usage, skipped: [], applied: [{ ...avoid, num: 2 }] }
  for (const row of [{ ...pair, suggestion: turn.suggestion }, { ...pair, memory: excludesSecond }]) {
    mock.mockResolvedValueOnce(reply({ ...detail, turns: [row] }))
    await expect(openConversation(csrf, item, signal)).rejects.toThrow()
  }
  mock.mockResolvedValueOnce(reply({ conversation: item, result: pair.result, memory: excludesSecond }))
  await expect(sendTurn(csrf, ordinary, pair.suggestion, signal, { ...memory, items: excludesSecond.applied }))
    .rejects.toThrow(MemoryError)
})
const grant = { ...memory, temporary_grant: crypto.randomUUID(), expires_in: 1800 }

it('临时授权的开启、复核与撤销始终绑定登录，查询不重新申请，编号不进网址', async () => {
  mock.mockResolvedValueOnce(reply(grant)).mockResolvedValueOnce(reply({ ...grant, expires_in: 1200 }))
    .mockResolvedValueOnce(reply({ revoked: true }))
  const approved = await temporaryMemory(csrf)
  expect(approved).toEqual(grant)
  expect((await temporaryMemory(csrf, approved, signal)).expires_in).toBe(1200)
  await revokeTemporary(csrf, approved.temporary_grant)
  const token = { temporary_grant: grant.temporary_grant }
  expect(mock.mock.calls.map(([url, init]) => {
    expect(url).toBe('/api/v1/me/conversations/temporary-memory')
    expect(init).toMatchObject({ cache: 'no-store', credentials: 'same-origin', headers: { 'X-CSRF-Token': csrf } })
    return [init?.method, JSON.parse(String(init?.body))]
  })).toEqual([['POST', {}], ['POST', token], ['DELETE', token]])
  expect(mock.mock.calls[2][1]?.keepalive).toBe(true)
})

it.each([
  { temporary_grant: crypto.randomUUID() }, { temporary_grant: null }, { version: 0 }, { version: 5 },
  { enabled: false, items: [] }, { items: [avoid] }, { expires_in: 1801 }, { expires_in: 0 }, { expires_in: 1.1 },
])('拒绝过期、串号或与原版不一致的只读授权 %#', async change => {
  mock.mockResolvedValueOnce(reply({ ...grant, ...change }))
  await expect(temporaryMemory(csrf, grant, signal)).rejects.toThrow(MemoryError)
  expect(mock).toHaveBeenCalledTimes(1)
})

it('已撤销的授权不自动重开，普通会话和走势分析禁止携带临时凭据', async () => {
  mock.mockResolvedValueOnce(reply({ error: { code: 'MEMORY_GRANT_INVALID' } }, 409))
  await expect(sendTurn(csrf, temporary, input, signal, grant)).rejects.toThrow(/授权已失效/)
  await expect(sendTurn(csrf, ordinary, input, signal, grant)).rejects.toThrow()
  await expect(sendTurn(csrf, temporary, { ...input, action: 'analyze', draft: null }, signal, grant)).rejects.toThrow()
  await expect(temporaryMemory(csrf, { ...grant, temporary_grant: '' })).rejects.toThrow()
  expect(mock).toHaveBeenCalledTimes(1)
})

it('临时选号只附加本次凭据和版本，拒绝意外存档、凭空出现的偏好或未核实授权', async () => {
  const response = { conversation: null, result, memory: usage }
  mock.mockResolvedValueOnce(reply(response)).mockResolvedValueOnce(reply({ ...response, conversation: item }))
    .mockResolvedValueOnce(reply(response)).mockResolvedValueOnce(reply({ conversation: null, result }))
  const send = () => sendTurn(csrf, temporary, input, signal, grant)
  expect((await send()).note).toContain('保留红球 02')
  expect(JSON.parse(String(mock.mock.calls[0][1]?.body))).toEqual({
    mode: 'temporary', conversation_id: null, base_version: 0, suggestion: turn.suggestion,
    temporary_grant: grant.temporary_grant, memory_version: grant.version,
  })
  await expect(send()).rejects.toThrow()
  await expect(sendTurn(csrf, temporary, input, signal)).rejects.toThrow()
  await expect(send()).rejects.toThrow()
})

it('撤销期间迟到的只读查询与建议不能交给下一轮对话', async () => {
  for (const view of [true, false]) {
    const controller = new AbortController()
    mock.mockImplementationOnce(async () => {
      controller.abort()
      return reply(view ? grant : { conversation: null, result, memory: usage })
    })
    const task = view ? temporaryMemory(csrf, grant, controller.signal) :
      sendTurn(csrf, temporary, input, controller.signal, grant)
    await expect(task).rejects.toMatchObject({ name: 'AbortError' })
  }
})

it('开关和偏好分两次提交，必须绑定会话和前一版本，关闭时不能提交号码', async () => {
  const off = { enabled: false, version: 2, items: [] }
  mock.mockResolvedValueOnce(reply(off)).mockResolvedValueOnce(reply({ ...off, enabled: true, version: 3 }))
    .mockResolvedValueOnce(reply(memory))
  const initial = await readMemory(csrf, signal)
  await expect(writeMemory(csrf, initial, { items: [keep] }, signal)).rejects.toThrow(MemoryError)
  const enabled = await writeMemory(csrf, initial, { enabled: true }, signal)
  expect(await writeMemory(csrf, enabled, { items: memory.items }, signal)).toEqual(memory)
  expect(mock.mock.calls.map(([url, init]) => {
    expect(url).toBe('/api/v1/me/preferences')
    expect(init).toMatchObject({ cache: 'no-store', credentials: 'same-origin', headers: { 'X-CSRF-Token': csrf } })
    return [init?.method, init?.body && JSON.parse(String(init.body))]
  })).toEqual([['GET', undefined], ['PUT', { base_version: 2, enabled: true }],
    ['PUT', { base_version: 3, items: memory.items }]])
})

it.each([
  { enabled: false }, { version: -1 }, { items: [keep, keep] }, { items: [{ ...avoid, num: 17 }] },
  { items: [{ ...keep, birthday: '2001-08-16' }] },
])('拒绝关闭时返回号码、越界、重复或附带多余字段的偏好 %#', async change => {
  mock.mockResolvedValueOnce(reply({ ...memory, ...change }))
  await expect(readMemory(csrf, signal)).rejects.toThrow(MemoryError)
})

it('未核实版本或内容时拒绝报告写入成功，冲突不重试', async () => {
  const clear = () => writeMemory(csrf, memory, { items: [] }, signal)
  mock.mockResolvedValueOnce(reply({ ...memory, version: 5 }))
    .mockResolvedValueOnce(reply({ ...memory, items: [], version: 6 }))
    .mockResolvedValueOnce(reply({ error: { code: 'MEMORY_VERSION_CONFLICT' } }, 409))
  await expect(clear()).rejects.toThrow(MemoryError)
  await expect(clear()).rejects.toThrow(MemoryError)
  await expect(clear()).rejects.toThrow(/其他设备/)
  expect(mock).toHaveBeenCalledTimes(3)
})

it('偏好仅限普通选号，锁定冲突由用户确认，发送版本而不上传整份偏好', async () => {
  await expect(sendTurn(csrf, { ...ordinary, temporary: true }, input, signal, memory)).rejects.toThrow()
  await expect(sendTurn(csrf, ordinary, { ...input, action: 'analyze', draft: null }, signal, memory)).rejects.toThrow()
  mock.mockResolvedValueOnce(reply({ error: { code: 'MEMORY_LOCK_CONFLICT' } }, 409))
    .mockResolvedValueOnce(reply({ conversation: item, result, memory: usage }))
  await expect(sendTurn(csrf, ordinary, input, signal, memory)).rejects.toMatchObject({ code: 'MEMORY_LOCK_CONFLICT' })
  expect(mock).toHaveBeenCalledTimes(1)
  const response = await sendTurn(csrf, ordinary, input, signal, memory, true)
  expect(response.note).toContain('本次沿用「保留红球 02」')
  expect(response.note).toContain('本次未采用「排除蓝球 01」')
  const body = { mode: 'ordinary', conversation_id: null, base_version: 0, suggestion: turn.suggestion, memory_version: 4 }
  expect(mock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([body, { ...body, confirm_locked: true }])
})

it.each([undefined, { ...usage, version: 3 }, { ...usage, skipped: [] },
  { ...usage, skipped: [keep] }, { ...usage, applied: [keep, avoid], skipped: [] },
])('拒绝与本次偏好或候选号码不符的解释 %#', async use => {
  mock.mockResolvedValueOnce(reply({ conversation: item, result, memory: use }))
  await expect(sendTurn(csrf, ordinary, input, signal, memory)).rejects.toThrow(AccountError)
})

it('旧卡片沿用当时的解释，不读取或恢复当前账号偏好', async () => {
  mock.mockResolvedValueOnce(reply({ ...detail, turns: [{ ...turn, memory: usage }] }))
  const { archived } = await openConversation(csrf, item, signal)
  expect(archived[0].memory).toContain('本次未采用「排除蓝球 01」')
  expect(mock).toHaveBeenCalledTimes(1)
})

it('临时请求不带会话引用或原始输入，拒绝返回持久会话的响应', async () => {
  mock.mockResolvedValueOnce(reply({ conversation: null, result })).mockResolvedValueOnce(reply({ conversation: item, result }))
  const send = () => sendTurn(csrf, { temporary: true, current: null }, input, signal)
  expect((await send()).conversation).toBeNull()
  await expect(send()).rejects.toThrow(AccountError)
  await expect(sendTurn(csrf, { temporary: true, current: item }, input, signal)).rejects.toThrow()
  expect(mock).toHaveBeenCalledTimes(2)
  const keys = mock.mock.calls.map(([path, init]) => {
    expect(path).toBe('/api/v1/me/conversations/suggest')
    expect(init).toMatchObject({ method: 'POST', cache: 'no-store', redirect: 'error', credentials: 'same-origin',
      headers: { 'X-CSRF-Token': csrf } })
    expect(JSON.parse(String(init!.body))).toEqual({ mode: 'temporary', conversation_id: null,
      base_version: 0, suggestion: turn.suggestion })
    return new Headers(init!.headers).get('Idempotency-Key')
  })
  expect(keys[0]).toBeTruthy()
  expect(keys[0]).not.toBe(keys[1])
})

it('普通续聊只接受同一会话的下一版本，拒绝串号或版本回退', async () => {
  for (const conversation of [null, item, { ...item, version: 2, id: crypto.randomUUID() }, { ...item, version: 2 }]) {
    mock.mockResolvedValueOnce(reply({ conversation, result }))
  }
  const send = () => sendTurn(csrf, { temporary: false, current: item }, input, signal)
  for (let i = 0; i < 3; i++) await expect(send()).rejects.toThrow(AccountError)
  expect((await send()).conversation?.version).toBe(2)
  expect(JSON.parse(String(mock.mock.calls[0][1]?.body))).toMatchObject({ conversation_id: item.id, base_version: 1 })
})

it('还原原期号码、当时的约束和历史次数，忽略自由说明', async () => {
  mock.mockResolvedValueOnce(reply(detail))
  const { archived } = await openConversation(csrf, item, signal)
  expect(archived[0]).toMatchObject({ archived: { issue: '2026142', generation: 1 },
    instruction: { draft: turn.suggestion.draft }, ticket: candidate })
  expect(archived[0].answer).not.toContain(result.explanation)
  expect(archived[0].simulated).toBe(true)
})

it('DeepSeek 授权仅随本次 suggestion 发送，检查来源后再更新账号会话', async () => {
  const approved = { ...input, provider_consent: 'deepseek' as const }
  const live = { ...result, simulated: false }
  mock.mockResolvedValueOnce(reply({ conversation: item, result: live }))
    .mockResolvedValueOnce(reply({ conversation: item, result }))
    .mockResolvedValueOnce(reply({ conversation: item, result: live }))
    .mockResolvedValueOnce(reply({ error: { code: 'BUDGET_EXHAUSTED' } }, 429))
  expect((await sendTurn(csrf, ordinary, approved, signal)).result.simulated).toBe(false)
  expect(JSON.parse(String(mock.mock.calls[0][1]?.body))).toEqual({
    mode: 'ordinary', conversation_id: null, base_version: 0,
    suggestion: { ...turn.suggestion, provider_consent: 'deepseek' },
  })
  await expect(sendTurn(csrf, ordinary, approved, signal)).rejects.toThrow(AccountError)
  await expect(sendTurn(csrf, ordinary, input, signal)).rejects.toThrow(AccountError)
  await expect(sendTurn(csrf, ordinary, approved, signal)).rejects.toThrow(/试用总额度/)
})

it('混合会话从各轮存档恢复来源，查看 DeepSeek 历史不会发起新请求', async () => {
  const current = { ...item, version: 2 }
  const live = { ...turn, version: 2, result: { ...result, simulated: false },
    suggestion: { ...turn.suggestion, provider_consent: null } }
  mock.mockResolvedValueOnce(reply({ ...detail, conversation: current, turns: [turn, live] }))
  const { archived } = await openConversation(csrf, current, signal)
  expect(archived.map(row => row.simulated)).toEqual([true, false])
  expect(archived[0].answer).toContain('模拟')
  expect(archived[1].answer).toContain('DeepSeek')
  expect(archived[1].answer).not.toMatch(/不可直接展示|模拟/)
  expect(mock).toHaveBeenCalledTimes(1)
})

const ask = {
  ...turn.suggestion, action: 'ask' as const, draft: { ...input.draft, pick: input.draft.locked },
}
const confirmed = {
  ...ask, message: '红球 01 的开出次数是多少？', provider_consent: 'deepseek' as const, question_consent: true,
}
const answer = { ...result, action: 'ask', simulated: false, candidate: null, explanation: '红球 01 开出 1 次。' }
const recorded = { ...turn, label: '自然语言提问', suggestion: ask, result: answer }

const reference = {
  issue: context.issue, generation: context.generation, from_issue: context.from_issue, to_issue: context.to_issue,
  candidate: null, answer: answer.explanation, token: 'c'.repeat(64),
}
const follow = { ...confirmed, message: '再详细解释一下。', reference, reference_consent: true }
const sessionId = crypto.randomUUID()
it('普通历史只使用后端重新签发的答复摘录，客户端不会恢复旧的引用或授权', async () => {
  mock.mockResolvedValueOnce(reply({ ...detail, turns: [{ ...recorded, result: { ...answer, reference } }] }))
  const { archived } = await openConversation(csrf, item, signal)
  expect(archived[0].reference).toEqual(reference)
  expect(archived[0].instruction.follow).toBeUndefined()
  for (const change of [{ reference }, { reference_consent: true }, { context_id: sessionId },
    { edit: { color: 'red', remove: 1 } }]) {
    const stored = { ...recorded, suggestion: { ...ask, ...change } }
    mock.mockResolvedValueOnce(reply({ ...detail, turns: [stored] }))
    await expect(openConversation(csrf, item, signal)).rejects.toThrow()
  }
})

it('普通续聊绑定原会话，临时追问使用本页标识，两者都要确认引用', async () => {
  const active = { ...ordinary, current: item }
  const temp = { ...follow, context_id: sessionId }
  await expect(sendTurn(csrf, ordinary, follow, signal)).rejects.toThrow()
  await expect(sendTurn(csrf, active, temp, signal)).rejects.toThrow()
  await expect(sendTurn(csrf, temporary, follow, signal)).rejects.toThrow()
  await expect(sendTurn(csrf, active, { ...follow, reference_consent: null }, signal)).rejects.toThrow()
  expect(mock).not.toHaveBeenCalled()
  mock.mockResolvedValueOnce(reply({ conversation: { ...item, version: 2 }, result: answer }))
    .mockResolvedValueOnce(reply({ conversation: null, result: answer }))
  await sendTurn(csrf, active, follow, signal)
  await sendTurn(csrf, temporary, temp, signal)
  expect(JSON.parse(String(mock.mock.calls[0][1]?.body))).toEqual({
    mode: 'ordinary', conversation_id: item.id, base_version: 1, suggestion: follow,
  })
  expect(JSON.parse(String(mock.mock.calls[1][1]?.body))).toEqual({
    mode: 'temporary', conversation_id: null, base_version: 0, suggestion: temp,
  })
})

it.each([ordinary, temporary])('仅明确确认的本次提问允许上传原文，拒绝附加偏好或临时授权 %#', async target => {
  mock.mockResolvedValueOnce(reply({ conversation: target.temporary ? null : item, result: answer }))
  const disabled = target.temporary ? grant : memory
  await expect(sendTurn(csrf, target, confirmed, signal, disabled)).rejects.toThrow()
  for (const change of [{ question_consent: null }, { provider_consent: null }, { message: '' }, { message: '验证码' }]) {
    await expect(sendTurn(csrf, target, { ...confirmed, ...change }, signal)).rejects.toThrow()
  }
  await sendTurn(csrf, target, confirmed, signal)
  expect(mock).toHaveBeenCalledTimes(1)
  expect(JSON.parse(String(mock.mock.calls[0][1]?.body))).toStrictEqual({
    mode: target.temporary ? 'temporary' : 'ordinary', conversation_id: null, base_version: 0, suggestion: confirmed,
  })
})

it.each([candidate, null])('恢复提问标签、已核实样本和纯文本，不重发原文或复用授权 %#', async selected => {
  const snapshot = { ...recorded, result: { ...answer, candidate: selected } }
  mock.mockResolvedValueOnce(reply({ ...detail, turns: [snapshot] }))
  const { archived } = await openConversation(csrf, item, signal)
  expect(archived[0]).toMatchObject({
    instruction: { label: '自然语言提问', action: 'ask' },
    answer: answer.explanation, simulated: false, statistics, ticket: selected,
  })
  expect(mock).toHaveBeenCalledTimes(1)
})

it.each([
  { label: confirmed.message }, { memory: usage }, { suggestion: confirmed }, { suggestion: { ...ask, question_consent: true } },
  { result: { ...answer, simulated: true } }, { result: { ...answer, explanation: 'https://example.com' } },
  { suggestion: { ...ask, draft: input.draft } },
])('拒绝历史中泄露问题、夹带偏好、未锁定号码或非法回复 %#', async change => {
  mock.mockResolvedValueOnce(reply({ ...detail, turns: [{ ...recorded, ...change }] }))
  await expect(openConversation(csrf, item, signal)).rejects.toThrow()
})

it.each([
  { conversation: { ...item, id: crypto.randomUUID() } }, { turns: [] }, { next_before: 1 },
  { turns: [{ ...turn, version: 2 }] },
  { turns: [{ ...turn, suggestion: { ...turn.suggestion, provider_consent: 'deepseek' } }] },
  { turns: [{ ...turn, suggestion: { ...turn.suggestion, expected_output: 'ticket' } }] },
  { turns: [{ ...turn, suggestion: input }] },
  { turns: [{ ...turn, result: { ...result, simulated: 'false' } }] },
  { turns: [{ ...turn, result: { ...result, generation: 2 } }] },
  { turns: [{ ...turn, result: { ...result, issue: '2026143' } }] },
  { turns: [{ ...turn, result: { ...result, candidate: { ...candidate, blue: 8 } } }] },
  { turns: [{ ...turn, result: { ...result, statistics: { ...statistics, sample_size: 2 } } }] },
])('拒绝错配、断页或无效号码的历史响应 %#', async change => {
  mock.mockResolvedValueOnce(reply({ ...detail, ...change }))
  await expect(openConversation(csrf, item, signal)).rejects.toThrow()
})

it('列表、分页、删除与额度均绑定当前会话，冲突不会静默重试', async () => {
  const latest = { ...item, version: 21 }
  mock.mockResolvedValueOnce(reply({ items: [latest], next_offset: null }))
    .mockResolvedValueOnce(reply({ ...detail, conversation: latest }))
    .mockResolvedValueOnce(reply({ error: { code: 'VERSION_CONFLICT' } }, 409))
    .mockResolvedValueOnce(reply({ id: item.id }))
    .mockResolvedValueOnce(reply({ limit: 2, remaining: 2, pending: 1, budget_available: true, enabled: true }))
  expect((await listConversations(csrf, 20, signal)).items).toEqual([latest])
  expect((await openConversation(csrf, latest, signal, 2)).archived).toHaveLength(1)
  await expect(deleteConversation(csrf, item, signal)).rejects.toThrow(/更新/)
  await deleteConversation(csrf, latest, signal)
  await expect(accountQuota(csrf, signal)).rejects.toThrow()
  expect(mock.mock.calls.map(([url, init]) => {
    expect(new Headers(init?.headers).get('X-CSRF-Token')).toBe(csrf)
    return init?.method + ' ' + String(url).replace('/api/v1/me/conversations', '')
  })).toEqual(['GET ?offset=20', 'GET /' + item.id + '?before=2', 'DELETE /' + item.id + '?version=1',
    'DELETE /' + item.id + '?version=21', 'GET /quota'])
})

it('退出时中止在途操作，旧会话响应不能交给新账号', async () => {
  const session = new AbortController()
  mock.mockImplementationOnce(async () => {
    session.abort()
    return reply(detail)
  })
  await expect(openConversation(csrf, item, session.signal)).rejects.toMatchObject({ name: 'AbortError' })
})
