import { afterEach, expect, it, vi } from 'vitest'
import { createHistory } from '../domain/picker'
import { chooseRecords, compareRecords, countRecords, draftCopies, type Choices } from './guestImport'
import { ImportSession } from './importSession'
import { PendingSync } from './pendingSync'
import type { GuestRecords } from './guestRecords'
import { copyIssue, type Change } from './syncApi'
import { slot } from './syncReplica'

const issue = '2026142'
const id = () => crypto.randomUUID()
const numbers = { reds: [1, 2, 3, 4, 5, 6], blue: 8 }
const pick = { ...numbers, id: id(), issue, origin: 'manual' as const }
const draft = { id: id(), issue, value: {
  origin: 'manual' as const, pick: { reds: [3], blue: null },
  locked: { reds: [3], blue: null }, excluded: { reds: [11], blues: [] },
} }
const favorite = { id: id(), value: { ...numbers, name: '周末' } }
const analysis = { issue, value: {
  startCode: '2026140', endCode: '2026141', connected: true,
  marks: [{ kind: 'circle' as const, id: id(), a: { code: issue, color: 'red' as const, n: 3 } }],
} }
const local: GuestRecords = { sourceId: id(), picks: [pick], drafts: [draft], favorites: [favorite], analyses: [analysis] }
const all = { selection: true, favorites: true, analyses: true }
const none = { selection: false, favorites: false, analyses: false }
const main: Change = { entity: 'draft', key: issue, value: createHistory({ reds: [3], blue: null }).present, version: 2 }
function rows(...items: Change[]) {
  return new Map(items.map(item => [slot(item.entity, item.key), item]))
}

afterEach(() => vi.unstubAllGlobals())

it('only prepares the chosen categories, keeping original ids and draft rules', () => {
  const plan = compareRecords(local, rows(), issue, [])
  expect(countRecords(chooseRecords(plan, none))).toBe(0)
  expect(chooseRecords(plan, { ...none, favorites: true })).toEqual({
    picks: [], drafts: [], analyses: [], favorites: [favorite],
  })
  expect(chooseRecords(plan, all)).toEqual({
    picks: [pick], drafts: [{ ...draft, mode: 'primary' }], favorites: [favorite], analyses: [analysis],
  })
})

it.each(['keep', 'copy', 'replace'] as const)('requires a decision even if only rules differ (%s)', mode => {
  const plan = compareRecords(local, rows(main), issue, [])
  expect(plan.conflict).toEqual(main.value)
  expect(chooseRecords(plan, all).drafts).toEqual([])
  expect(chooseRecords(plan, { ...all, draft: mode }).drafts).toEqual(
    mode === 'keep' ? [] : [{ ...draft, mode }])
  expect(chooseRecords(plan, { ...none, draft: mode }).drafts).toEqual([])
})

it.each(['2026143', undefined])('never reassigns picks or drafts when the current issue is %s', code => {
  const plan = compareRecords(local, rows(main), code, [])
  expect(plan.closed).toBe(2)
  expect(plan.conflict).toBeNull()
  expect(chooseRecords(plan, all)).toEqual({ picks: [], drafts: [], favorites: [favorite], analyses: [analysis] })
})

it('omits matching tickets, identical copies and existing analyses, retaining different favorite names', () => {
  const key = issue + ':' + id()
  const account = rows(main, { ...main, key, value: draft.value },
    { entity: 'favorite', key: id(), version: 3, value: favorite.value },
    { entity: 'analysis', key: issue, version: 4, value: { ...analysis.value, updatedAt: 1 } })
  expect(draftCopies(account)).toEqual([{ issue, id: key, value: draft.value }])
  const other = { id: id(), value: { ...numbers, name: '另一组' } }
  const otherPick = { ...pick, id: id(), blue: 7 }
  const plan = compareRecords({ ...local, picks: [pick, otherPick], favorites: [favorite, other] }, account, issue, [numbers])
  expect(plan).toMatchObject({ repeated: 2, conflict: null })
  expect(chooseRecords(plan, all)).toEqual({ picks: [otherPick], drafts: [], favorites: [other], analyses: [] })
})

it.each([true, false])('only blocks a new analysis import after a joint history deletion (%s)', historyDeleted => {
  const account = rows(
    { entity: 'sheet', key: issue, value: null, version: 2, removed: true },
    { entity: 'analysis', key: issue, value: null, version: 5, historyDeleted })
  const plan = compareRecords(local, account, '2026143', [])
  expect(plan.deletedAnalyses).toBe(historyDeleted ? 1 : 0)
  expect(chooseRecords(plan, all)).toEqual({
    picks: [], drafts: [], favorites: [favorite], analyses: historyDeleted ? [] : [analysis],
  })
})

it('does not confuse a different issue or a malformed copy id with the current primary', () => {
  expect(copyIssue(issue)).toBeUndefined()
  expect(copyIssue(issue + ':broken')).toBeUndefined()
  expect(copyIssue(issue + ':' + id() + ':extra')).toBeUndefined()
  const account = rows({ ...main, key: '2026141:' + id(), value: draft.value })
  const plan = compareRecords(local, account, issue, [])
  expect(chooseRecords(plan, all).drafts).toEqual([{ ...draft, mode: 'primary' }])
})

function mockServer(data: object, status = 200) {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout, clearTimeout }))
  const trace = id()
  const network = vi.fn().mockImplementation(async (_, init) => Response.json({
    request_id: trace, operation_id: JSON.parse(init.body).request_id, replayed: false, ...data,
  }, {
    status, headers: { 'X-Request-ID': trace, 'Cache-Control': 'no-store' },
  }))
  vi.stubGlobal('fetch', network)
  return network
}

function confirm(choices: Choices = all) {
  return new ImportSession('token').confirm(local.sourceId!, 3,
    chooseRecords(compareRecords(local, rows(), issue, []), choices), new AbortController().signal)
}

it('posts only approved fields to the bound account with the reviewed version', async () => {
  const items = [{ kind: 'mark', local_id: analysis.value.marks[0].id, status: 'imported' }]
  const network = mockServer({ revision: 4, imported: 1, skipped: 0, items })
  const { input, result } = await confirm({ ...none, analyses: true })
  expect(result).toMatchObject({ imported: 1, skipped: 0, items, operation_id: input.request_id })
  expect(network).toHaveBeenCalledOnce()
  const [url, init] = network.mock.calls[0]
  expect(url).toBe('/api/v1/me/imports')
  expect(init).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store', headers: { 'X-CSRF-Token': 'token' } })
  expect(JSON.parse(init.body)).toEqual({
    source_id: local.sourceId, request_id: expect.any(String), base_version: 3,
    picks: [], drafts: [], favorites: [], analyses: [analysis],
  })
})

const items = [
  { kind: 'pick', local_id: pick.id, status: 'imported' },
  { kind: 'draft', local_id: draft.id, status: 'imported' },
  { kind: 'favorite', local_id: favorite.id, status: 'imported' },
  { kind: 'mark', local_id: analysis.value.marks[0].id, status: 'imported' },
]
const receipt = { revision: 4, imported: 4, skipped: 0, items }

it.each([
  { revision: 4, imported: 3, skipped: 0 }, { revision: 3, imported: 4, skipped: 0 },
  { revision: 4, imported: -1, skipped: 5 }, { revision: 4, imported: 3.5, skipped: 0.5 },
  { revision: 5 }, { operation_id: id() }, { replayed: 'false' },
  { items: null }, { items: items.slice(1) }, { items: [...items].reverse() },
  { items: [{ ...items[0], kind: 'mark' }, ...items.slice(1)] },
  { items: [{ ...items[0], local_id: id() }, ...items.slice(1)] },
  { items: [{ ...items[0], status: 'duplicate' }, ...items.slice(1)] },
  { items: [{ ...items[0], status: 'bad' }, ...items.slice(1)], imported: 3, skipped: 1 },
])('rejects inconsistent or unrelated receipts %#', async data => {
  mockServer({ ...receipt, ...data })
  await expect(confirm()).rejects.toThrow('无法确认')
})

function tab() {
  const storage = new Map<string, string>()
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  })
  return storage
}

const selected = () => structuredClone(chooseRecords(compareRecords(local, rows(), issue, []), all))
const signal = () => new AbortController().signal

it('validates each mark independently and accepts mixed outcomes', async () => {
  const records = selected()
  const second = { ...analysis.value.marks[0], id: id(), a: { ...analysis.value.marks[0].a, n: 7 } }
  records.analyses[0].value.marks.push(second)
  expect(countRecords(records)).toBe(5)
  const mixed = { imported: 2, skipped: 3, revision: 4, items: [
    ...items.slice(0, 3).map(item => ({ ...item, status: item.kind === 'favorite' ? 'duplicate' : 'closed' })),
    items[3], { kind: 'mark', local_id: second.id, status: 'imported' },
  ] }
  mockServer(mixed)
  const session = new ImportSession('token')
  const { result } = await session.confirm(local.sourceId!, 3, records, signal())
  expect(result).toMatchObject(mixed)
  expect(session.pending).toBeUndefined()
  expect(session.last?.result).toBe(result)
  session.clear()
  expect(session.last).toBeUndefined()
})

it('can confirm zero changes at the original cursor', async () => {
  const same = { imported: 0, skipped: 4, revision: 0, items: items.map(i => ({ ...i, status: 'duplicate' })) }
  mockServer(same)
  const session = new ImportSession('token')
  expect((await session.confirm(local.sourceId!, 0, selected(), signal())).result).toMatchObject(same)
})

it('retries only the approved snapshot after refresh without disturbing queued sync edits', async () => {
  const storage = tab()
  const edits = new PendingSync('token')
  await edits.save([favorite])
  const network = mockServer({ ...receipt, replayed: true }).mockRejectedValueOnce(new TypeError('offline'))
  const records = selected()
  const session = new ImportSession('token')
  await expect(session.confirm(local.sourceId!, 3, records, signal())).rejects.toThrow('无法确认')
  const raw = network.mock.calls[0][1].body
  records.favorites[0].value.name = '新名称'
  const sealed = storage.get('shicai-import-v1')!
  expect(sealed).toBeTruthy()
  for (const field of [local.sourceId!, favorite.value.name, session.pending!.request_id]) {
    expect(sealed).not.toContain(field)
  }
  const refreshed = new ImportSession('token')
  expect(await refreshed.restore()).toEqual(JSON.parse(raw))
  await expect(refreshed.confirm(local.sourceId!, 4, records, signal())).rejects.toThrow('无法确认')
  expect(network).toHaveBeenCalledOnce()
  expect((await refreshed.retry(signal())).result.replayed).toBe(true)
  expect(network.mock.calls[1][1].body).toBe(raw)
  expect(storage.has('shicai-import-v1')).toBe(false)
  expect(await edits.read()).toEqual([favorite])
})

it.each(['VERSION_CONFLICT', 'REQUEST_REUSED', 'IMPORT_RECEIPT_UNAVAILABLE', 'INVALID_QUERY'])(
  'clears the pending operation on a definitive rejection (%s)', async code => {
    const storage = tab()
    mockServer({ error: { code } }, 409)
    const session = new ImportSession('token')
    await expect(session.confirm(local.sourceId!, 3, selected(), signal())).rejects.toThrow()
    expect(session.pending).toBeUndefined()
    expect(storage.size).toBe(0)
  })

it('keeps a memory-only retry when storage is unavailable and the receipt is incomplete', async () => {
  vi.stubGlobal('sessionStorage', undefined)
  const network = mockServer({ ...receipt, items: [] })
  const session = new ImportSession('token')
  await expect(session.confirm(local.sourceId!, 3, selected(), signal())).rejects.toThrow('无法确认')
  expect(session.volatile).toBe(true)
  const retry = mockServer(receipt)
  await session.retry(signal())
  expect(retry.mock.calls[0][1].body).toBe(network.mock.calls[0][1].body)
  expect(session.pending).toBeUndefined()
})

it('never carries consent to a second session or sends on restore', async () => {
  const storage = tab()
  const network = mockServer({}, 503)
  const session = new ImportSession('token')
  await expect(session.confirm(local.sourceId!, 3, selected(), signal())).rejects.toThrow('无法确认')
  expect(await new ImportSession('other').restore()).toBeUndefined()
  expect(storage.size).toBe(0)
  session.clear()
  await expect(session.retry(signal())).rejects.toThrow()
  expect(network).toHaveBeenCalledOnce()
})

it('does not submit after cancellation while restoring the tab', async () => {
  const storage = tab()
  const network = mockServer(receipt)
  const session = new ImportSession('token')
  const controller = new AbortController()
  const confirmation = session.confirm(local.sourceId!, 3, selected(), controller.signal)
  controller.abort()
  session.clear()
  await expect(confirmation).rejects.toThrow()
  expect(storage.size).toBe(0)
  expect(network).not.toHaveBeenCalled()
})

it('drops a stale identity instead of attempting a second import on the new session', async () => {
  const request = mockServer({ error: { code: 'SESSION_CHANGED' } }, 403)
  const stale = vi.fn()
  window.addEventListener('shicai-session-stale', stale)
  await expect(confirm()).rejects.toThrow('登录已变化')
  expect(stale).toHaveBeenCalledOnce()
  expect(request).toHaveBeenCalledOnce()
})
