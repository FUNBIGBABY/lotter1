import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getSession } from './authApi'

vi.mock('../trialModes', () => ({ personal: true, live: false }))

const fetchMock = vi.fn<typeof fetch>()
const owner = { email: 'p***@example.invalid', csrf: 'f'.repeat(64), stage: 'write' }

function reply(overrides: object = {}) {
  const id = crypto.randomUUID()
  return Response.json({ request_id: id, ...owner, ...overrides },
    { headers: { 'X-Request-ID': id, 'Cache-Control': 'no-store', 'X-Shicai-Personal': '1',
      'X-Shicai-Storage': 'persistent' } })
}

beforeEach(() => {
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('location', new URL('http://127.0.0.1:5198/'))
  vi.stubGlobal('navigator', {})
  vi.stubGlobal('fetch', fetchMock.mockReset())
})
afterEach(() => vi.unstubAllGlobals())

it('requests a local personal session explicitly without sending identity or login data', async () => {
  fetchMock.mockResolvedValueOnce(reply())
  expect(await getSession()).toEqual(owner)
  expect(fetchMock).toHaveBeenCalledOnce()
  expect(fetchMock).toHaveBeenCalledWith('/api/v1/session', expect.objectContaining({
    method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: { 'X-Shicai-Personal': '1' }, body: undefined,
  }))
})

it('serializes first visits across tabs when Web Locks are available', async () => {
  const request = vi.fn((_key, _options, read) => read())
  vi.stubGlobal('navigator', { locks: { request } })
  const { signal } = new AbortController()
  fetchMock.mockResolvedValueOnce(reply())
  expect(await getSession(signal)).toEqual(owner)
  expect(request).toHaveBeenCalledWith('shicai-personal-session', { signal }, expect.any(Function))
})

it('refuses non-personal origins before fetching a session', async () => {
  for (const url of ['http://localhost:5197', 'http://127.0.0.1', 'https://127.0.0.1:5197', 'http://example.invalid:5197']) {
    vi.stubGlobal('location', new URL(url))
    await expect(getSession()).rejects.toMatchObject({ code: 'AUTH_UNAVAILABLE' })
  }
  expect(fetchMock).not.toHaveBeenCalled()
})

it('requires an explicit personal response, a matching request ID and no-store', async () => {
  for (const [name, value] of [
    ['X-Shicai-Personal', ''], ['X-Shicai-Personal', 'true'], ['X-Shicai-Personal', '1, 1'],
    ['X-Request-ID', crypto.randomUUID()], ['Cache-Control', 'public'],
  ]) {
    const response = reply()
    if (value) response.headers.set(name, value)
    else response.headers.delete(name)
    fetchMock.mockResolvedValueOnce(response)
    await expect(getSession()).rejects.toMatchObject({ code: 'AUTH_UNAVAILABLE' })
  }
})

it('never falls back to a guest, a partial session or an unmasked user', async () => {
  for (const fields of [
    { email: null }, { email: 'plain@example.invalid' }, { csrf: '' },
    { stage: 'off', email: null }, { stage: 'login' }, { stage: 'import' },
  ]) {
    fetchMock.mockResolvedValueOnce(reply(fields))
    await expect(getSession()).rejects.toMatchObject({ code: 'AUTH_UNAVAILABLE' })
  }
})

it.each(['', 'temporary', 'live', 'persistent, persistent'])('rejects other or ambiguous storage responses (%s)', async value => {
  const response = reply()
  if (value) response.headers.set('X-Shicai-Storage', value)
  else response.headers.delete('X-Shicai-Storage')
  fetchMock.mockResolvedValueOnce(response)
  await expect(getSession()).rejects.toMatchObject({ code: 'AUTH_UNAVAILABLE' })
})
