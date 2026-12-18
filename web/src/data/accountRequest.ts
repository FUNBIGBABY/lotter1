import { live, personal } from '../trialModes'

// Account requests must never follow a redirect or reuse a cached response.
export async function accountRequest<T>(path: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  csrf: string | undefined, input: object | undefined, signal: AbortSignal | undefined,
  failure: (code?: string, retryAfter?: number, detail?: string) => Error,
  options: { idempotencyKey?: string; keepalive?: boolean; timeoutMs?: number } = {}): Promise<T> {
  const controller = new AbortController()
  signal?.throwIfAborted()
  const cancel = () => controller.abort()
  signal?.addEventListener('abort', cancel, { once: true })
  const timeout = window.setTimeout(cancel, options.timeoutMs ?? 10000)
  try {
    const session = path === 'session' && method === 'GET'
    const response = await fetch('/api/v1/' + path, {
      signal: controller.signal, method, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      keepalive: options.keepalive,
      headers: {
        ...(session && personal ? { 'X-Shicai-Personal': '1' } : {}),
        ...(input ? { 'Content-Type': 'application/json' } : {}),
        ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
        ...(options.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : {}),
      },
      body: input ? JSON.stringify(input) : undefined,
    })
    const body = await response.json()
    controller.signal.throwIfAborted()
    if (!body?.request_id || body.request_id !== response.headers.get('X-Request-ID') ||
        response.headers.get('Cache-Control') !== 'no-store') throw failure()
    if (session && response.headers.get('X-Shicai-Personal') !== (personal ? '1' : null)) throw failure()
    // Only the read-only exporter built for old sites may open a temporary profile.
    if (session && personal && (live || import.meta.env.LEGACY_MIGRATION_EXPORT !== true) &&
        response.headers.get('X-Shicai-Storage') !== (live ? 'live' : 'persistent')) throw failure()
    if (!response.ok) {
      const { code, retry_after: retry } = body.error ?? {}
      if (code === 'ACCOUNT_PAUSED' && path !== 'session') {
        window.dispatchEvent(new Event('shicai-account-paused'))
      }
      const retryAfter = Number.isSafeInteger(retry) && retry >= 0 ? retry : undefined
      if ((code === 'SOLVE_CONFLICT' || code === 'SOLVE_LIMIT') && typeof body.error.message === 'string' &&
          body.error.message.length <= 180) throw failure(code, retryAfter, body.error.message)
      throw failure(typeof code === 'string' ? code : undefined, retryAfter)
    }
    return body
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof AccountError) throw error
    throw failure()
  } finally {
    signal?.removeEventListener('abort', cancel)
    window.clearTimeout(timeout)
  }
}

export class AccountError extends Error {}
