import { afterEach, expect, it, vi } from 'vitest'
import { createHistory } from '../domain/picker'
import { chooseRecords, compareRecords, countRecords, draftCopies, importRecords, type Choices } from './guestImport'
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
  const network = vi.fn().mockResolvedValue(Response.json({ request_id: trace, ...data }, {
    status, headers: { 'X-Request-ID': trace, 'Cache-Control': 'no-store' },
  }))
  vi.stubGlobal('fetch', network)
  return network
}

function confirm(choices: Choices = all) {
  return importRecords('token', local.sourceId!, 3,
    chooseRecords(compareRecords(local, rows(), issue, []), choices), new AbortController().signal)
}

it('posts only approved fields to the bound account with the reviewed version', async () => {
  const network = mockServer({ revision: 4, imported: 1, skipped: 0 })
  await expect(confirm({ ...none, analyses: true })).resolves.toEqual({ imported: 1, skipped: 0 })
  expect(network).toHaveBeenCalledOnce()
  const [url, init] = network.mock.calls[0]
  expect(url).toBe('/api/v1/me/imports')
  expect(init).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store', headers: { 'X-CSRF-Token': 'token' } })
  expect(JSON.parse(init.body)).toEqual({
    source_id: local.sourceId, request_id: expect.any(String), base_version: 3,
    picks: [], drafts: [], favorites: [], analyses: [analysis],
  })
})

it.each([
  { revision: 4, imported: 3, skipped: 0 }, { revision: 3, imported: 4, skipped: 0 },
  { revision: 4, imported: -1, skipped: 5 }, { revision: 4, imported: 3.5, skipped: 0.5 },
])('does not report unconfirmed receipt counts as a successful import %#', async data => {
  mockServer(data)
  await expect(confirm()).rejects.toThrow('无法确认')
})

it('drops a stale identity instead of attempting a second import on the new session', async () => {
  const request = mockServer({ error: { code: 'SESSION_CHANGED' } }, 403)
  const stale = vi.fn()
  window.addEventListener('shicai-session-stale', stale)
  await expect(confirm()).rejects.toThrow('登录已变化')
  expect(stale).toHaveBeenCalledOnce()
  expect(request).toHaveBeenCalledOnce()
})
