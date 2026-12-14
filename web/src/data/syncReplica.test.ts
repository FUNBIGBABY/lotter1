import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createHistory, type Draft } from '../domain/picker'
import { PendingSync } from './pendingSync'
import type { Edit, Values } from './syncApi'
import { slot, SyncReplica } from './syncReplica'

const csrf = 'a'.repeat(64)
const code = '2026142'
const id = crypto.randomUUID()
const draft = (n: number) => createHistory({ reds: [n], blue: null }).present
const favorite = { name: '周末常用', reds: [1, 2, 3, 4, 5, 6], blue: 16 }
const scratch = (version: number, value: Draft | null) =>
  ({ entity: 'draft', key: code, version, removed: !value, value })
const star = (version: number, value: Values['favorite'] | null) =>
  ({ entity: 'favorite', key: id, version, removed: !value, value })
const changes = '/api/v1/me/changes'
const network = vi.fn<typeof fetch>()
const storage = new Map<string, string>()
const listeners: (() => void)[] = []

function reply(body: object, status = 200) {
  const trace = crypto.randomUUID()
  return Response.json({ ...body, request_id: trace }, {
    status, headers: { 'Cache-Control': 'no-store', 'X-Request-ID': trace },
  })
}
const page = (cursor: number, rows: object[], reset = false, more = false) =>
  reply({ cursor, changes: rows, reset, more })
const accepted = (revision: number, change: object, replayed = false) => reply({ revision, change, replayed })
const writes = () => network.mock.calls.flatMap(([url, options]) => options?.method === 'PUT'
  ? [{ url, body: JSON.parse(String(options.body)) as Omit<Edit, 'entity' | 'key'> }] : [])

beforeEach(() => {
  storage.clear()
  vi.stubGlobal('fetch', network.mockReset())
  vi.stubGlobal('window', Object.assign(new EventTarget(), { setInterval, clearInterval, setTimeout, clearTimeout }))
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }))
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  })
})
afterEach(() => {
  for (const stop of listeners.splice(0)) stop()
  vi.unstubAllGlobals()
})

async function open(token = csrf) {
  const replica = new SyncReplica(token)
  listeners.push(replica.start())
  await replica.flush()
  return replica
}

it('keeps the cursor and all rows unchanged when a later page fails, then resets an expired cursor', async () => {
  network.mockResolvedValueOnce(page(2, [scratch(2, draft(3)), star(1, favorite)], true))
  const replica = await open()
  network.mockResolvedValueOnce(page(3, [scratch(3, draft(4))], false, true))
    .mockRejectedValueOnce(new Error('disconnected'))
  await replica.refresh()
  expect(replica.getSnapshot()).toMatchObject({ cursor: 2, status: 'offline' })
  expect(replica.getSnapshot().items.get(slot('draft', code))?.value).toEqual(draft(3))

  network.mockResolvedValueOnce(page(3, [scratch(3, draft(4))], false, true))
    .mockResolvedValueOnce(page(4, [star(4, null)]))
  await replica.refresh()
  expect(replica.getSnapshot()).toMatchObject({ cursor: 4, status: 'ready' })
  expect(replica.getSnapshot().items.get(slot('draft', code))?.value).toEqual(draft(4))
  expect(replica.getSnapshot().items.get(slot('favorite', id))).toMatchObject({ version: 4, value: null })

  network.mockResolvedValueOnce(page(12, [scratch(10, draft(7))], true))
  await replica.refresh()
  expect(replica.getSnapshot().cursor).toBe(12)
  expect(replica.getSnapshot().items.has(slot('favorite', id))).toBe(false)
  expect(network.mock.calls.map(([url]) => url)).toEqual([changes, ...[2, 3, 2, 3, 4].map(n => changes + '?after=' + n)])
})

it('coalesces offline edits, pulls first on reconnect and preserves independent changes from other devices', async () => {
  network.mockResolvedValueOnce(page(2, [scratch(2, draft(1))], true))
  const replica = await open()
  window.dispatchEvent(new Event('offline'))
  // Creating and clearing a brand-new item locally needs no server deletion.
  replica.set('favorite', id, favorite)
  replica.set('favorite', id, null)
  expect(replica.getSnapshot().pending).toBe(0)
  replica.set('draft', code, draft(3))
  replica.set('draft', code, draft(6))
  expect(replica.getSnapshot()).toMatchObject({ pending: 1, status: 'offline' })
  expect(writes()).toHaveLength(0)
  network.mockResolvedValueOnce(page(3, [star(3, favorite)]))
    .mockResolvedValueOnce(accepted(4, scratch(4, draft(6))))
  window.dispatchEvent(new Event('online'))
  await replica.flush()
  expect(writes()).toEqual([{ url: '/api/v1/me/drafts/' + code, body: {
    base_version: 2, request_id: expect.any(String), value: draft(6),
  } }])
  // The write receipt is not the next pull cursor.
  expect(replica.getSnapshot()).toMatchObject({ cursor: 3, pending: 0, status: 'ready' })
  expect(replica.getSnapshot().items.get(slot('favorite', id))?.value).toEqual(favorite)
  expect(replica.getSnapshot().items.get(slot('draft', code))?.version).toBe(4)
})

it.each([false, true])('shows both sides of a stale draft and writes only after an explicit choice (keep local %s)', async keep => {
  network.mockResolvedValueOnce(page(2, [scratch(2, draft(1))], true))
  const replica = await open()
  network.mockResolvedValueOnce(reply({ error: { code: 'VERSION_CONFLICT' } }, 409))
    .mockResolvedValueOnce(page(5, [scratch(5, draft(8))]))
  replica.set('draft', code, draft(3))
  await replica.flush()
  const snapshot = replica.getSnapshot()
  expect(snapshot.status).toBe('conflict')
  expect(snapshot.conflicts).toMatchObject([{
    local: { value: draft(3), base_version: 2 }, remote: { value: draft(8), version: 5 },
  }])
  expect(writes()).toHaveLength(1)
  if (keep) network.mockResolvedValueOnce(accepted(6, scratch(6, draft(3))))
  replica.resolve(snapshot.conflicts[0].local, keep)
  await replica.flush()
  expect(replica.getSnapshot()).toMatchObject({ pending: 0, conflicts: [], status: 'ready' })
  expect(replica.getSnapshot().items.get(slot('draft', code))?.value).toEqual(draft(keep ? 3 : 8))
  expect(writes()).toHaveLength(keep ? 2 : 1)
  if (keep) {
    expect(writes()[1].body.base_version).toBe(5)
    expect(writes()[1].body.request_id).not.toBe(writes()[0].body.request_id)
  }
})

it('recovers a lost response after reload with the original id and never restores a later deletion', async () => {
  network.mockResolvedValueOnce(page(0, [], true)).mockRejectedValueOnce(new Error('lost response'))
  const first = await open()
  first.set('favorite', id, favorite)
  await first.flush()
  const original = writes()[0]
  expect(first.getSnapshot().status).toBe('offline')
  // Use actual encryption with in-memory session storage and wait for its commit.
  await vi.waitFor(async () => {
    const saved = await new PendingSync(csrf).read()
    expect(saved[0]?.flight?.request_id).toBe(original.body.request_id)
  })
  expect([...storage.values()].join('')).not.toContain(favorite.name)
  listeners.pop()!()
  network.mockResolvedValueOnce(page(2, [star(2, null)], true))
    .mockResolvedValueOnce(accepted(1, star(2, null), true))
  const second = await open()
  expect(writes()).toEqual([original, original])
  expect(second.getSnapshot().items.get(slot('favorite', id))).toMatchObject({ version: 2, value: null })
  expect(second.getSnapshot().pending).toBe(0)
  expect(storage.size).toBe(0)
  network.mockResolvedValueOnce(accepted(3, star(3, favorite)))
  second.set('favorite', id, favorite)
  await second.flush()
  expect(writes()[2].body.base_version).toBe(2)
  expect(writes()[2].body.request_id).not.toBe(original.body.request_id)
})

it('cannot read or submit the previous session’s pending data after switching accounts', async () => {
  network.mockResolvedValueOnce(page(0, [], true))
  const first = await open()
  window.dispatchEvent(new Event('offline'))
  first.set('favorite', id, favorite)
  await vi.waitFor(() => expect(storage.size).toBe(1))
  listeners.pop()!()
  network.mockResolvedValueOnce(page(0, [], true))
  const second = await open('b'.repeat(64))
  expect(second.getSnapshot().items.size).toBe(0)
  expect(writes()).toHaveLength(0)
  expect(storage.size).toBe(0)
})

it('sends an in-flight edit and its later deletion in order with separate request ids and versions', async () => {
  network.mockResolvedValueOnce(page(2, [star(2, favorite)], true))
  const replica = await open()
  const edited = { ...favorite, blue: 7 }
  network.mockResolvedValueOnce(accepted(4, star(4, edited))).mockResolvedValueOnce(accepted(5, star(5, null)))
  replica.set('favorite', id, edited)
  replica.set('favorite', id, null)
  await replica.flush()
  expect(writes().map(write => write.body)).toMatchObject([
    { base_version: 2, value: edited }, { base_version: 4, value: null },
  ])
  expect(writes()[0].body.request_id).not.toBe(writes()[1].body.request_id)
  expect(replica.getSnapshot().items.get(slot('favorite', id))).toMatchObject({ version: 5, value: null })
})

it('does not erase a newer draft on a late pick receipt and consumes just the matching draft version', async () => {
  network.mockResolvedValueOnce(page(5, [scratch(5, draft(9))], true))
  const replica = await open()
  network.mockResolvedValueOnce(page(5, []))
  replica.consumed(code, 2, 3)
  await replica.flush()
  expect(replica.getSnapshot().items.get(slot('draft', code))?.value).toEqual(draft(9))
  network.mockResolvedValueOnce(page(6, [scratch(6, null), {
    entity: 'sheet', key: code, value: null, removed: false, version: 1,
  }]))
  replica.consumed(code, 5, 6)
  await replica.flush()
  expect(replica.getSnapshot().items.get(slot('draft', code))).toMatchObject({ version: 6, value: null })
  expect(replica.getSnapshot().items.get(slot('sheet', code))?.version).toBe(1)
  expect(writes()).toHaveLength(0)
})

it('keeps the same historical point independent across target issues, even after deleting one analysis', async () => {
  const next = '2026143'
  const a = { code: '2026141', color: 'red', n: 8 } as const
  const analysis = (target: string, version: number, blue: number) => ({
    entity: 'analysis', key: target, version, removed: false,
    value: {
      startCode: '2026130', endCode: '2026141', connected: true, updatedAt: 1797200000000,
      marks: [{ kind: 'line', id: crypto.randomUUID(), a, b: { code: target, color: 'blue', n: blue } }],
    },
  })
  const old = analysis(code, 1, 2)
  const recent = analysis(next, 2, 6)
  network.mockResolvedValueOnce(page(2, [old, recent], true))
  const replica = await open()
  const get = (target: string) => replica.getSnapshot().items.get(slot('analysis', target))?.value
  expect(get(code)).toEqual(old.value)
  expect(get(next)).toEqual(recent.value)
  network.mockResolvedValueOnce(page(3, [{ ...old, version: 3, value: null, removed: true }]))
  await replica.refresh()
  expect(get(code)).toBeNull()
  expect(get(next)).toEqual(recent.value)
})
