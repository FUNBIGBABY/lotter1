import { personal } from '../trialModes'
import { AccountError, accountRequest } from '../data/accountRequest'
import type { components } from '../data/api.generated'
import { describePreferences, updatePreferences, type Preference } from '../domain/preferences'
import { toTicket } from '../domain/tickets'

type Api = components['schemas']
export type Memory = Pick<Api['PreferenceState'], 'enabled' | 'version' | 'items'>
export type TemporaryMemory = Memory & Pick<Api['TemporaryMemory'], 'temporary_grant' | 'expires_in'>
export type Change = { enabled: boolean } | { items: Preference[] }

export class MemoryError extends AccountError {
  constructor(readonly code?: string) {
    super(code === 'MEMORY_LOCK_CONFLICT' ? '长期偏好与手动锁定冲突，本次仍保留锁定号码吗？' :
      code === 'SESSION_CHANGED' ? (personal ? '个人会话已变化，请重新连接。' : '登录状态已变化，请重新登录。') :
      code === 'MEMORY_GRANT_INVALID' ? '本次授权已失效，请重新开启。' :
      code === 'MEMORY_DISABLED' ? '偏好记忆已关闭，请刷新后再试。' :
      code === 'MEMORY_VERSION_CONFLICT'
        ? '偏好已在其他设备更新，请刷新后再操作。'
        : '未能核实偏好，请刷新后重试。')
  }
}
const failure = (code?: string) => new MemoryError(code)

function check(ok: unknown): asserts ok {
  if (!ok) throw failure()
}

function validItems(items: Preference[]) {
  check(Array.isArray(items) && items.length <= 49 && items.every(item => item &&
    Object.keys(item).length === 3 && (item.color === 'red' || item.color === 'blue') &&
    Number.isInteger(item.num) && item.num > 0 && item.num <= (item.color === 'red' ? 33 : 16) &&
    ['keep', 'exclude', 'like'].includes(item.choice)))
  check(new Set(items.map(item => item.color + item.num)).size === items.length &&
    typeof updatePreferences([], items) !== 'string')
}
function checkedState(state: Memory) {
  check(typeof state?.enabled === 'boolean' && Number.isSafeInteger(state.version) && state.version >= 0)
  validItems(state.items)
  check(state.enabled || !state.items.length)
  return { enabled: state.enabled, version: state.version, items: state.items }
}

export function samePreferences(a: Preference[], b: Preference[]) {
  return a.length === b.length && a.every(p => b.some(q =>
    p.color === q.color && p.num === q.num && p.choice === q.choice))
}

export async function readMemory(csrf: string, signal: AbortSignal) {
  return checkedState(await accountRequest<Api['PreferenceState']>('me/preferences', 'GET', csrf, undefined, signal, failure))
}

const temporaryPath = 'me/conversations/temporary-memory'
const grantId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/

// A fresh grant is requested only by the switch. A query must never renew it.
export async function temporaryMemory(csrf: string, current?: TemporaryMemory, signal?: AbortSignal): Promise<TemporaryMemory> {
  if (current) check(grantId.test(current.temporary_grant))
  const body = current ? { temporary_grant: current.temporary_grant } : {}
  const reply = await accountRequest<Api['TemporaryMemory']>(temporaryPath, 'POST', csrf, body, signal, failure)
  const state = checkedState(reply)
  const { temporary_grant, expires_in } = reply
  check(state.enabled && state.version > 0 && typeof temporary_grant === 'string' && grantId.test(temporary_grant) &&
    Number.isSafeInteger(expires_in) && expires_in > 0 && expires_in <= 1800)
  if (current) check(temporary_grant === current.temporary_grant && state.version === current.version &&
    samePreferences(state.items, current.items))
  return { ...state, temporary_grant, expires_in }
}

export async function revokeTemporary(csrf: string, temporary_grant: string) {
  check(grantId.test(temporary_grant))
  const result = await accountRequest<Api['TemporaryMemoryRevoked']>(temporaryPath, 'DELETE', csrf, { temporary_grant },
    undefined, failure, { keepalive: true })
  check(result.revoked === true)
}

export async function writeMemory(csrf: string, previous: Memory, change: Change, signal: AbortSignal) {
  if ('items' in change) {
    check(previous.enabled)
    validItems(change.items)
  }
  const body = { base_version: previous.version, ...change }
  const result = checkedState(await accountRequest<Api['PreferenceState']>('me/preferences', 'PUT', csrf, body, signal, failure))
  check(result.version === previous.version + 1)
  if ('items' in change) check(result.enabled && samePreferences(change.items, result.items))
  else check(result.enabled === change.enabled)
  return result
}

// Check historical explanations against their snapshot, never against the user's current choices.
export function memoryNote(use: Api['MemoryUse'], candidate: Api['Candidate'] | Api['Candidate'][] | null, expected?: Memory) {
  check(use && Number.isSafeInteger(use.version) && use.version > 0 && Array.isArray(use.applied) && Array.isArray(use.skipped))
  const all = [...use.applied, ...use.skipped]
  validItems(all)
  if (expected) check(expected.enabled && expected.version === use.version && samePreferences(all, expected.items))
  const batch = Array.isArray(candidate) ? candidate : [candidate]
  check(batch.length > 0 && batch.length <= 5 && batch.every(value => {
    const ticket = value && toTicket(value)
    return ticket && use.applied.every(item => {
      const chosen = item.color === 'red' ? ticket.reds.includes(item.num) : ticket.blue === item.num
      return item.choice === 'exclude' ? !chosen : chosen
    })
  }))
  const kept = use.applied.length ? '本次沿用「' + describePreferences(use.applied) + '」。' : ''
  const skipped = use.skipped.length ? '本次未采用「' + describePreferences(use.skipped) + '」。' : ''
  return kept + skipped
}
