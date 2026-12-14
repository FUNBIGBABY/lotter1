// Only unsent operations survive a refresh in the same tab. The decryption
// key is derived from the live session, never written to browser storage.
const encode = new TextEncoder()
const keys = { pending: 'shicai-pending-v1', import: 'shicai-import-v1' }

// Logout must work even after reloading a paused tab without a decryption key.
export function hasPendingSync() {
  try { return !!sessionStorage.getItem(keys.pending) } catch { return false }
}
export function discardAccountJournals() {
  try {
    for (const key of Object.values(keys)) sessionStorage.removeItem(key)
  } catch { /* Storage may be disabled. */ }
}
const bytes = (text: string) => Uint8Array.from(atob(text), s => s.charCodeAt(0))
function base64(data: Uint8Array) {
  let text = ''
  for (let i = 0; i < data.length; i += 8192) text += String.fromCharCode(...data.subarray(i, i + 8192))
  return btoa(text)
}

export class PendingSync {
  private key?: Promise<CryptoKey>
  private generation = 0
  constructor(private readonly csrf: string, private readonly scope: 'pending' | 'import' = 'pending') {}
  private get storageKey() { return keys[this.scope] }
  private sessionKey() {
    return this.key ??= crypto.subtle.digest('SHA-256', encode.encode('shicai-' + this.scope + ':' + this.csrf))
      .then(raw => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']))
  }
  async read() {
    const data = sessionStorage.getItem(this.storageKey)
    if (!data) return []
    const [nonce, ciphertext] = data.split('.')
    const value = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes(nonce) },
      await this.sessionKey(), bytes(ciphertext))
    return JSON.parse(new TextDecoder().decode(value))
  }
  async save(pending: unknown[]) {
    const generation = ++this.generation
    if (!pending.length) return sessionStorage.removeItem(this.storageKey)
    const payload = encode.encode(JSON.stringify(pending))
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await this.sessionKey(), payload)
    if (generation === this.generation) sessionStorage.setItem(this.storageKey, base64(iv) + '.' + base64(new Uint8Array(sealed)))
  }
  cancel() { ++this.generation }
  clear() {
    this.cancel()
    try { sessionStorage.removeItem(this.storageKey) } catch { /* Private storage may be unavailable. */ }
  }
}
