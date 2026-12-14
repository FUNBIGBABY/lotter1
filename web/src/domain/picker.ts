import { complete, digits, empty, type Color, type Selection } from './chart'

export type Mode = 'pick' | 'lock' | 'exclude'
export const originLabels = { manual: '手选', random: '随机', mixed: '混合', ai: 'AI 辅助' } as const
export type Origin = keyof typeof originLabels
export type Draft = {
  origin: Origin
  pick: Selection
  locked: Selection
  excluded: { reds: readonly number[]; blues: readonly number[] }
}
export type History = { present: Draft; past: readonly Draft[]; future: readonly Draft[] }
type BallAction = { type: 'ball'; mode: Mode; color: Color; n: number }
export type Action = BallAction | { type: 'random' | 'clear' | 'resetRules' | 'undo' | 'redo' }

const ascending = (a: number, b: number) => a - b
const reds = Array.from({ length: 33 }, (_, i) => i + 1)
const blues = Array.from({ length: 16 }, (_, i) => i + 1)

function unrestrained(pick: Selection, origin: Origin = 'manual'): Draft {
  return { pick, origin, locked: empty, excluded: { reds: [], blues: [] } }
}

export function createHistory(pick: Selection = empty, origin: Origin = 'manual'): History {
  const initial = { reds: [...pick.reds].sort(ascending), blue: pick.blue }
  return { present: unrestrained(initial, origin), past: [], future: [] }
}

function toggle(values: readonly number[], n: number) {
  return values.includes(n) ? values.filter(v => v !== n) : [...values, n].sort(ascending)
}

function editBall(draft: Draft, { mode, color, n }: BallAction): Draft | string {
  const { pick, locked, excluded } = draft
  const red = color === 'red'
  const label = (red ? '红球 ' : '蓝球 ') + digits(n)
  const pool = red ? reds : blues
  if (!pool.includes(n)) return '号码超出可选范围'
  const selected = red ? pick.reds.includes(n) : pick.blue === n
  const fixed = red ? locked.reds.includes(n) : locked.blue === n
  const key = red ? 'reds' : 'blues'
  const blocked = excluded[key].includes(n)

  if (mode === 'exclude') {
    if (fixed) return label + ' 已锁定，请先解锁并取消选号'
    if (selected) return label + ' 已选中，请先取消选号'
    const values = toggle(excluded[key], n)
    if (pool.length - values.length < (red ? 6 : 1)) {
      return red ? '至少保留 6 个可选红球，请先恢复一个红球' : '至少保留 1 个可选蓝球，请先恢复一个蓝球'
    }
    return { ...draft, excluded: { ...excluded, [key]: values } }
  }

  if (blocked) return label + ' 已排除，请先解除排除'
  if (mode === 'pick' && fixed) return label + ' 已锁定，请先解锁'
  if (!red && locked.blue !== null && !fixed) return '蓝球 ' + digits(locked.blue) + ' 已锁定，请先解锁'
  if (red && !selected && pick.reds.length === 6) return '红球已选满 6 个，请先取消一个再替换'
  if (mode === 'lock' && !red && !selected && pick.blue !== null) {
    return '已选蓝球 ' + digits(pick.blue) + '，请先取消再锁定其他蓝球'
  }

  const updated = red
    ? { ...pick, reds: toggle(pick.reds, n) }
    : { ...pick, blue: selected ? null : n }
  const origin = draft.origin === 'manual' || (!updated.reds.length && !updated.blue) ? 'manual' : 'mixed'
  if (mode === 'pick') return { ...draft, pick: updated, origin }
  return {
    ...draft,
    origin: selected ? draft.origin : origin,
    pick: selected ? pick : updated,
    locked: red ? { ...locked, reds: toggle(locked.reds, n) } : { ...locked, blue: fixed ? null : n },
  }
}

function combinations(total: number, count: number) {
  let ways = 1
  for (let i = 1; i <= count; i++) ways = ways * (total - i + 1) / i
  return ways
}

// Each possible next red starts a block of combinations. Skip entire blocks until
// the chosen index falls in one. This visits at most 33 numbers and never retries.
function chooseReds(pool: number[], count: number, index: number) {
  const result: number[] = []
  for (let i = 0; i < pool.length && result.length < count; i++) {
    const block = combinations(pool.length - i - 1, count - result.length - 1)
    if (index < block) result.push(pool[i])
    else index -= block
  }
  return result
}

function randomPick(draft: Draft, rng: () => number): Draft | string {
  const { pick, locked, excluded } = draft
  const replace = complete(pick)
  const keep = replace ? locked : pick
  // Put the old unlocked numbers first. When replacing a full pick, its exact
  // combination is now index zero and we can draw uniformly from all the rest.
  const redPool = [
    ...pick.reds.filter(n => !keep.reds.includes(n)),
    ...reds.filter(n => !pick.reds.includes(n) && !excluded.reds.includes(n)),
  ]
  const bluePool = keep.blue !== null ? [keep.blue] : [
    ...(pick.blue === null ? [] : [pick.blue]),
    ...blues.filter(n => pick.blue !== n && !excluded.blues.includes(n)),
  ]
  const needed = 6 - keep.reds.length
  const total = combinations(redPool.length, needed) * bluePool.length
  const first = replace ? 1 : 0
  if (total <= first) return '当前规则只有一种组合，请先解锁号码或减少排除的号码'
  const index = first + Math.floor(rng() * (total - first))
  const chosen = chooseReds(redPool, needed, Math.floor(index / bluePool.length))
  return {
    ...draft,
    origin: keep.reds.length || keep.blue || excluded.reds.length || excluded.blues.length ? 'mixed' : 'random',
    pick: { reds: [...keep.reds, ...chosen].sort(ascending), blue: bluePool[index % bluePool.length] },
  }
}

export function apply(history: History, action: Action, rng = Math.random): { history: History; error?: string } {
  const { present, past, future } = history
  let next: Draft | string
  switch (action.type) {
    case 'undo':
      if (!past.length) return { history }
      return { history: { present: past[past.length - 1], past: past.slice(0, -1), future: [...future, present] } }
    case 'redo':
      if (!future.length) return { history }
      return { history: { present: future[future.length - 1], past: [...past, present], future: future.slice(0, -1) } }
    case 'ball':
      next = editBall(present, action)
      break
    case 'random':
      next = randomPick(present, rng)
      break
    case 'clear':
    case 'resetRules': {
      const { pick, locked, excluded } = present
      const hasRules = locked.reds.length || locked.blue !== null || excluded.reds.length || excluded.blues.length
      if (!hasRules && (action.type === 'resetRules' || (!pick.reds.length && pick.blue === null))) return { history }
      next = action.type === 'clear' ? unrestrained(empty) : unrestrained(pick, present.origin)
      break
    }
  }
  if (typeof next === 'string') return { history, error: next }
  return { history: { present: next, past: [...past.slice(-99), present], future: [] } }
}
