import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { emptyBook } from '../domain/book'
import { createHistory } from '../domain/picker'
import { candidateChange, deleteHistory, getHistory, getSheet, writeSheet, type SheetChange } from './sheetApi'

const fetchMock = vi.fn<typeof fetch>()
const csrf = 'a'.repeat(64)
const code = '2026142'
const pick = { id: crypto.randomUUID(), reds: [1, 2, 3, 4, 5, 6], blue: 7, origin: 'manual' as const }
const sheet = { code, draw_date: '2026-12-10', version: 1, closed: false, picks: [pick] }
const receipt = { sheet, revision: 4, accepted_at: '2026-12-10T18:00:00+08:00', replayed: false }
const item = { code, draw_date: sheet.draw_date, count: 1 }
const deletion = { request_id: crypto.randomUUID(), base_version: 1, analysis_version: 4, delete_analysis: true }
const deleted = { code, operation_id: deletion.request_id, revision: 6, replayed: false, delete_analysis: true }
const signal = () => new AbortController().signal
function reply(body: object, status = 200) {
  const id = crypto.randomUUID()
  return Response.json({ ...body, request_id: id }, {
    status, headers: { 'X-Request-ID': id, 'Cache-Control': 'no-store' },
  })
}

beforeEach(() => {
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('fetch', fetchMock.mockReset())
})
afterEach(() => vi.unstubAllGlobals())

it('binds sheet reads and cursor pages to the current session', async () => {
  fetchMock.mockResolvedValueOnce(reply(sheet)).mockResolvedValueOnce(reply({ items: [item], next_before: code }))
  expect(await getSheet(code, csrf)).toEqual(sheet)
  expect(await getHistory(csrf, '2026143')).toEqual({ items: [item], next_before: code })
  expect(fetchMock.mock.calls.map(([path, config]) => {
    expect(config).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'error',
      credentials: 'same-origin', headers: { 'X-CSRF-Token': csrf } })
    expect(config?.body).toBeUndefined()
    return path
  })).toEqual(['/api/v1/me/issues/2026142', '/api/v1/me/history?before=2026143'])
})

it('retains the original request id on an explicit retry and uses the newer sheet after a removal', async () => {
  const request_id = crypto.randomUUID()
  const removed = { ...sheet, version: 2, closed: true, picks: [] }
  const change: SheetChange = { action: 'add', request_id, base_version: 0, entry: pick }
  fetchMock.mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(reply({ ...receipt, replayed: true, sheet: removed }))
  await expect(writeSheet(code, csrf, change)).rejects.toMatchObject({ code: 'SHEET_UNAVAILABLE' })
  expect(fetchMock).toHaveBeenCalledTimes(1)
  expect(await writeSheet(code, csrf, change)).toEqual({ replayed: true, sheet: removed, revision: receipt.revision })
  for (const [, init] of fetchMock.mock.calls) {
    expect(JSON.parse(String(init?.body))).toEqual({ request_id, base_version: 0,
      reds: pick.reds, blue: pick.blue, origin: 'manual' })
  }
})

it.each(['ai', 'mixed'] as const)('A25 confirms only the %s candidate without consuming an account draft', async origin => {
  const draft = { ...createHistory({ reds: [12], blue: null }).present, id: code }
  const book = { ...emptyBook(code), ...sheet, draft }
  const ticket = { reds: [2, 7, 8, 9, 11, 15], blue: 8 }
  const candidate = createHistory(ticket, origin).present
  const change = candidateChange(book, candidate)
  if (typeof change === 'string') throw new Error(change)
  const picks = [pick, { ...ticket, id: crypto.randomUUID(), origin }]
  fetchMock.mockResolvedValueOnce(reply({ ...receipt, sheet: { ...sheet, version: 2, picks } }))
  expect((await writeSheet(code, csrf, change)).sheet.picks).toEqual(picks)
  const [url, request] = fetchMock.mock.calls[0]
  expect(url).toBe('/api/v1/me/issues/' + code + '/picks')
  expect(request).toMatchObject({ method: 'POST', headers: { 'X-CSRF-Token': csrf } })
  expect(JSON.parse(String(request?.body))).toEqual({
    request_id: change.request_id, base_version: sheet.version, ...ticket, origin,
  })
  expect(book.draft).toBe(draft)
  expect(candidateChange({ ...book, picks }, candidate)).toContain('已在本期')
  expect(candidateChange(book, { ...candidate, pick: draft.pick })).toContain('还需选择')
  expect(fetchMock).toHaveBeenCalledOnce()
})

it('A25 ignores a delayed candidate receipt after leaving its account or issue', async () => {
  const candidate = createHistory(pick, 'ai').present
  const change = candidateChange(emptyBook(code), candidate)
  if (typeof change === 'string') throw new Error(change)
  const active = new AbortController()
  fetchMock.mockResolvedValueOnce(reply({ ...receipt, sheet: { ...sheet, picks: [{ ...pick, origin: 'ai' }] } }))
  const saved = writeSheet(code, csrf, change, active.signal)
  active.abort()
  await expect(saved).rejects.toMatchObject({ name: 'AbortError' })
  expect(fetchMock).toHaveBeenCalledOnce()
})

it('sends only the changed row and version, never the other entries or device fields', async () => {
  const base = { request_id: crypto.randomUUID(), base_version: 0 }
  fetchMock.mockResolvedValueOnce(reply(receipt))
    .mockResolvedValueOnce(reply({ ...receipt, sheet: { ...sheet, version: 2, picks: [] } }))
  await writeSheet(code, csrf, { ...base, action: 'edit', entry: pick })
  const remove = { request_id: crypto.randomUUID(), base_version: 1 }
  await writeSheet(code, csrf, { ...remove, action: 'remove', id: pick.id })
  const url = '/api/v1/me/issues/' + code + '/picks/' + pick.id
  expect(fetchMock.mock.calls.map(([path, init]) => [path, init?.method, JSON.parse(String(init?.body))]))
    .toEqual([[url, 'PUT', { ...base, reds: pick.reds, blue: pick.blue, origin: pick.origin }], [url, 'DELETE', remove]])
})

it('rejects mismatched issues, impossible dates, duplicate combinations and invalid cursors', async () => {
  for (const invalid of [{ code: '2026141' }, { draw_date: '2026-02-30' }, { picks: [pick, { ...pick, id: crypto.randomUUID() }] }]) {
    fetchMock.mockResolvedValueOnce(reply({ ...sheet, ...invalid }))
    await expect(getSheet(code, csrf)).rejects.toMatchObject({ code: 'SHEET_UNAVAILABLE' })
  }
  for (const invalid of [{ items: [item, item], next_before: null }, { items: [item], next_before: '20' },
    { items: [{ ...item, count: 0 }], next_before: null }]) {
    fetchMock.mockResolvedValueOnce(reply(invalid))
    await expect(getHistory(csrf)).rejects.toMatchObject({ code: 'SHEET_UNAVAILABLE' })
  }
})

it.each([false, true])('only submits the approved scope and original versions on a deletion retry (%s)', async delete_analysis => {
  const input = { ...deletion, delete_analysis, picks: [pick], user_id: 'other' }
  const replay = { ...deleted, delete_analysis, replayed: true }
  fetchMock.mockRejectedValueOnce(new Error('connection lost')).mockResolvedValueOnce(reply(replay))
  await expect(deleteHistory(code, csrf, input, signal())).rejects.toMatchObject({ code: 'SHEET_UNAVAILABLE' })
  expect(fetchMock).toHaveBeenCalledTimes(1)
  await expect(deleteHistory(code, csrf, input, signal())).resolves.toMatchObject(replay)
  for (const [url, init] of fetchMock.mock.calls) {
    expect(url).toBe('/api/v1/me/history/2026142')
    expect(init).toMatchObject({ method: 'DELETE', redirect: 'error', cache: 'no-store',
      credentials: 'same-origin', headers: { 'X-CSRF-Token': csrf } })
    expect(JSON.parse(String(init?.body))).toEqual({ ...deletion, delete_analysis })
  }
})

it.each([{ code: '2026143' }, { operation_id: crypto.randomUUID() }, { revision: 4 },
  { revision: 4.5 }, { delete_analysis: false }, { replayed: 0 }])(
  'rejects an invalid or mismatched history receipt %#', async invalid => {
    fetchMock.mockResolvedValueOnce(reply({ ...deleted, ...invalid }))
    await expect(deleteHistory(code, csrf, deletion, signal())).rejects.toMatchObject({ code: 'SHEET_UNAVAILABLE' })
  })

it.each(['VERSION_CONFLICT', 'ISSUE_OPEN', 'HISTORY_NOT_FOUND', 'SCHEDULE_UNKNOWN', 'REQUEST_REUSED'])(
  'does not retry a rejected deletion (%s)', async reason => {
    fetchMock.mockResolvedValueOnce(reply({ error: { code: reason } }, reason === 'HISTORY_NOT_FOUND' ? 404 : 409))
    await expect(deleteHistory(code, csrf, deletion, signal())).rejects.toMatchObject({ code: reason })
    expect(fetchMock).toHaveBeenCalledOnce()
  })

it('never sends an invalid issue or a cancelled deletion', async () => {
  await expect(deleteHistory('../other', csrf, deletion, signal())).rejects.toMatchObject({ code: 'INVALID_HISTORY' })
  await expect(deleteHistory(code, csrf, deletion, AbortSignal.abort())).rejects.toThrow()
  expect(fetchMock).not.toHaveBeenCalled()
})

it('propagates conflicts without retrying or echoing untrusted details', async () => {
  fetchMock.mockResolvedValueOnce(reply({ error: { code: 'VERSION_CONFLICT', message: 'private' } }, 409))
  await expect(writeSheet(code, csrf, { request_id: crypto.randomUUID(), action: 'add', base_version: 1, entry: pick }))
    .rejects.toMatchObject({ code: 'VERSION_CONFLICT', message: expect.stringContaining('其他设备') })
  expect(fetchMock).toHaveBeenCalledTimes(1)
})
