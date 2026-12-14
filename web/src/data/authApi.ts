import type { components } from './api.generated'

type Api = components['schemas']
export type AuthSession = Pick<Api['SessionStatus'], 'email' | 'csrf'>

const messages = {
  INVALID_EMAIL: '请检查邮箱地址。',
  INVALID_QUERY: '请检查输入后重试。',
  CODE_INVALID: '验证码有误，请检查后重试。',
  CODE_EXPIRED: '验证码已过期，请重新获取。',
  CODE_USED: '验证码已使用或已被替换，请使用最新的验证码。',
  REGISTRATION_EXPIRED: '建号确认已失效，请重新验证邮箱。',
  SESSION_CHANGED: '登录状态已变化，请重新确认。',
  RATE_LIMITED: '尝试次数过多，请稍后重试。',
  DELIVERY_FAILED: '未能发送验证码，请稍后重试。',
  AUTH_UNAVAILABLE: '暂时无法连接账号服务。请检查网络后重试。',
}

export class AuthFailure extends Error {
  constructor(readonly code: keyof typeof messages, readonly retryAfter?: number) {
    super(messages[code])
  }
}

type Input = Api['EmailInput'] | Api['VerifyInput'] | Api['RegisterInput']

async function request<T>(path: string, signal?: AbortSignal, csrf?: string, input?: Input): Promise<T> {
  const controller = new AbortController()
  signal?.throwIfAborted()
  const cancel = () => controller.abort()
  signal?.addEventListener('abort', cancel, { once: true })
  const timeout = window.setTimeout(cancel, 10000)
  try {
    const response = await fetch('/api/v1/' + path, {
      signal: controller.signal, method: input ? 'POST' : csrf !== undefined ? 'DELETE' : 'GET',
      credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: {
        ...(input ? { 'Content-Type': 'application/json' } : {}),
        ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
      },
      body: input ? JSON.stringify(input) : undefined,
    })
    const body = await response.json()
    controller.signal.throwIfAborted()
    if (!body?.request_id || body.request_id !== response.headers.get('X-Request-ID') ||
        response.headers.get('Cache-Control') !== 'no-store') {
      throw new AuthFailure('AUTH_UNAVAILABLE')
    }
    if (!response.ok) {
      const error: Api['AuthProblem'] | undefined = body.error
      if (error && typeof error.code === 'string' && Object.hasOwn(messages, error.code)) {
        const retry = error.retry_after
        throw new AuthFailure(error.code as keyof typeof messages,
          typeof retry === 'number' && Number.isSafeInteger(retry) && retry >= 0 ? retry : undefined)
      }
      throw new AuthFailure('AUTH_UNAVAILABLE')
    }
    return body
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof AuthFailure) throw error
    throw new AuthFailure('AUTH_UNAVAILABLE')
  } finally {
    signal?.removeEventListener('abort', cancel)
    window.clearTimeout(timeout)
  }
}

function sessionOf(value: Api['SessionStatus'], signedIn?: boolean): AuthSession {
  const { email, csrf } = value
  if (typeof csrf !== 'string' || !/^[a-f0-9]{64}$/.test(csrf) ||
      (email !== null && (typeof email !== 'string' || !/^.\*\*\*@[^@\s]+$/.test(email))) ||
      (signedIn !== undefined && signedIn !== (email !== null))) throw new AuthFailure('AUTH_UNAVAILABLE')
  return { email, csrf }
}

export async function getSession(signal?: AbortSignal) {
  return sessionOf(await request<Api['SessionStatus']>('session', signal))
}

export async function sendCode(email: string, csrf: string, signal?: AbortSignal) {
  const sent = await request<Api['CodeSent']>('auth/code', signal, csrf, { email })
  if (typeof sent.challenge_id !== 'string' || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(sent.challenge_id) ||
      !Number.isSafeInteger(sent.expires_in) || sent.expires_in <= 0 ||
      !Number.isSafeInteger(sent.resend_in) || sent.resend_in <= 0) throw new AuthFailure('AUTH_UNAVAILABLE')
  return { challengeId: sent.challenge_id, expiresIn: sent.expires_in, resendIn: sent.resend_in }
}

export async function verifyCode(challengeId: string, code: string, csrf: string, signal?: AbortSignal):
Promise<{ session: AuthSession } | { registrationToken: string }> {
  const data = await request<Api['SessionStatus'] | Api['RegistrationRequired']>(
    'auth/verify', signal, csrf, { challenge_id: challengeId, code })
  if ('registration_token' in data) {
    if (typeof data.registration_token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(data.registration_token)
        || 'email' in data || 'csrf' in data) {
      throw new AuthFailure('AUTH_UNAVAILABLE')
    }
    return { registrationToken: data.registration_token }
  }
  return { session: sessionOf(data, true) }
}

export async function register(registrationToken: string, csrf: string, signal?: AbortSignal) {
  return sessionOf(await request<Api['SessionStatus']>('auth/register', signal, csrf,
    { registration_token: registrationToken }), true)
}

export async function logout(csrf: string, signal?: AbortSignal) {
  return sessionOf(await request<Api['SessionStatus']>('session', signal, csrf), false)
}
