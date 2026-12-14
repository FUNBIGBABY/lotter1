import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AuthFailure, getSession, logout, register, sendCode, verifyCode } from './authApi'

const fetchMock = vi.fn<typeof fetch>()
const csrf = 'f'.repeat(64)
const challenge = crypto.randomUUID()
const proof = 'x'.repeat(43)
const address = 'pick+1@example.invalid'
const loggedIn = { email: 'p***@example.invalid', csrf }

function reply(data: unknown, status = 200) {
  const id = crypto.randomUUID()
  return Response.json({ request_id: id, ...data as object },
    { status, headers: { 'X-Request-ID': id, 'Cache-Control': 'no-store' } })
}

beforeEach(() => {
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('fetch', fetchMock.mockReset())
})
afterEach(() => vi.unstubAllGlobals())

it('keeps signup explicit and sends only the fields of each step', async () => {
  fetchMock.mockResolvedValueOnce(reply({ email: null, csrf }))
    .mockResolvedValueOnce(reply({ challenge_id: challenge, expires_in: 300, resend_in: 60 }))
    .mockResolvedValueOnce(reply({ registration_token: proof }))
  expect(await getSession()).toEqual({ email: null, csrf })
  expect(await sendCode(address, csrf)).toEqual({ challengeId: challenge, expiresIn: 300, resendIn: 60 })
  expect(await verifyCode(challenge, '023456', csrf)).toEqual({ registrationToken: proof })
  expect(fetchMock).toHaveBeenCalledTimes(3)
  fetchMock.mockResolvedValueOnce(reply(loggedIn)).mockResolvedValueOnce(reply({ email: null, csrf }))
  expect(await register(proof, csrf)).toEqual(loggedIn)
  expect((await logout(csrf)).email).toBeNull()
  expect(fetchMock.mock.calls.map(([url, config]) => {
    expect(config).toMatchObject({ cache: 'no-store', redirect: 'error', credentials: 'same-origin' })
    if (config?.method !== 'GET') expect(config?.headers).toMatchObject({ 'X-CSRF-Token': csrf })
    return [url, config?.method, config?.body && JSON.parse(String(config.body))]
  })).toEqual([
    ['/api/v1/session', 'GET', undefined],
    ['/api/v1/auth/code', 'POST', { email: address }],
    ['/api/v1/auth/verify', 'POST', { challenge_id: challenge, code: '023456' }],
    ['/api/v1/auth/register', 'POST', { registration_token: proof }],
    ['/api/v1/session', 'DELETE', undefined],
  ])
})

it('accepts a masked existing account without registration', async () => {
  fetchMock.mockResolvedValueOnce(reply(loggedIn))
  expect(await verifyCode(challenge, '012345', csrf)).toEqual({ session: loggedIn })
  expect(fetchMock).toHaveBeenCalledTimes(1)
})

it('honors a rate limit without echoing provider diagnostics or retrying', async () => {
  fetchMock.mockResolvedValueOnce(reply({ error: { code: 'RATE_LIMITED', message: address, retry_after: 52 } }, 429))
  const failure = await sendCode(address, csrf).catch(error => error)
  expect(failure).toMatchObject({ code: 'RATE_LIMITED', retryAfter: 52 })
  expect(failure.message).not.toContain(address)
  expect(fetchMock).toHaveBeenCalledTimes(1)
})

it('rejects responses with lost request identity, wrong cache policy or unmasked email', async () => {
  const missing = reply(loggedIn)
  missing.headers.delete('X-Request-ID')
  const cached = reply(loggedIn)
  cached.headers.set('Cache-Control', 'public')
  for (const value of [missing, cached, reply({ email: address, csrf }), reply({ email: null, csrf: '' })]) {
    fetchMock.mockResolvedValueOnce(value)
    await expect(getSession()).rejects.toBeInstanceOf(AuthFailure)
  }
})

it('ignores a late response after cancellation', async () => {
  const controller = new AbortController()
  fetchMock.mockResolvedValueOnce(reply(loggedIn))
  const pending = verifyCode(challenge, '012345', csrf, controller.signal)
  controller.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
})
