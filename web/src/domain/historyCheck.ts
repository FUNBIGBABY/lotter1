import type { components } from '../data/api.generated'
import type { Color } from './chart'
import { hasResult, type Draw } from './draw'
import type { HistoryRequest } from './historyQuery'
import { trendStats } from './trendStats'

type HistoryResult = components['schemas']['HistoryResult']
type Sample = HistoryResult['recent']
export const metrics = { frequency: '出现频次', omission: '遗漏', repeat: '重号', overview: '走势概览', draws: '逐期开奖' }
export const colors = { red: '红球', blue: '蓝球', both: '红蓝球' }
const size = (w: Sample) => w.verified + w.skipped
const code = (s: string) => typeof s === 'string' && /^\d+$/.test(s)
const within = (n: number, max: number) => Number.isInteger(n) && n >= 0 && n <= max
export const gap = (older: string, row: Draw) => !!row.gapBefore || row.previousCode !== older

function validSeries(w: Sample, color: Color) {
  const counts = w[`${color}_counts`], omissions = w[`${color}_omissions`]
  const perDraw = color === 'red' ? 6 : 1
  return Array.isArray(counts) && counts.length === (color === 'red' ? 33 : 16) &&
    Array.isArray(omissions) && omissions.length === counts.length &&
    counts.every(n => within(n, w.verified)) && counts.reduce((sum, n) => sum + n, 0) === w.verified * perDraw &&
    omissions.filter(n => n === 0).length === (w.suffix ? perDraw : 0) &&
    omissions.every((n, i) => !w.suffix ? n === null :
      n !== null && within(n, w.suffix) && counts[i] + n <= w.verified && (n === w.suffix || counts[i] > 0))
}

// Archived statistics may lack the original publication. Still reject impossible
// denominators, per-ball totals, omissions, and extra or substituted draw lists.
function validSample(w: Sample, showDraws: boolean) {
  if (!w || !code(w.from_issue) || !code(w.to_issue) || !within(w.verified, 100) || !w.verified ||
      !within(w.skipped, 100 - w.verified) || (w.from_issue === w.to_issue) !== (size(w) === 1) ||
      !within(w.gaps, size(w) - 1) || !within(w.comparable, Math.min(w.verified - 1, size(w) - 1 - w.gaps)) ||
      !within(w.suffix, w.comparable + 1) || (!w.skipped && !w.suffix) ||
      (!w.skipped && !w.gaps && w.suffix !== w.verified) ||
      !within(w.red_repeat, w.comparable) || !within(w.blue_repeat, w.comparable) ||
      !validSeries(w, 'red') || !validSeries(w, 'blue') || !Array.isArray(w.draws)) return false
  if (!showDraws) return !w.draws.length
  const { draws } = w
  if (w.skipped || w.verified > 5 || draws.length !== w.verified || draws[0]?.code !== w.from_issue ||
      draws.at(-1)?.code !== w.to_issue || new Set(draws.map(d => d?.code)).size !== draws.length ||
      !draws.every(d => d && code(d.code) && Array.isArray(d.reds) &&
        hasResult({ ...d, date: '', previousCode: null }))) return false
  // The archived list has no predecessor links. Only the known suffix
  // establishes omissions, and a gap-free list also establishes repeats.
  const latest = [...draws].reverse()
  const series = (color: Color) => w[`${color}_counts`].every((count, i) => {
    const hit = (d: Sample['draws'][number]) => color === 'red' ? d.reds.includes(i + 1) : d.blue === i + 1
    const last = latest.findIndex(hit)
    return count === latest.filter(hit).length &&
      w[`${color}_omissions`][i] === (last < 0 ? w.suffix : Math.min(last, w.suffix))
  })
  return series('red') && series('blue') && (!!w.gaps || (
    draws.filter((d, i) => i && d.reds.some(n => draws[i - 1].reds.includes(n))).length === w.red_repeat &&
    draws.filter((d, i) => i && d.blue === draws[i - 1].blue).length === w.blue_repeat))
}

// Recompute against the exact confirmed rows. Never infer adjacency by subtracting issue codes.
function matchesRows(w: Sample, rows: readonly Draw[]) {
  const stats = trendStats(rows)
  if (!stats?.summary || rows[0].code !== w.from_issue || rows.at(-1)!.code !== w.to_issue ||
      stats.verified !== w.verified || stats.skipped !== w.skipped || stats.gaps !== w.gaps ||
      stats.summary.comparableDraws !== w.comparable || stats.summary.repeatDraws !== w.red_repeat ||
      stats.draws.filter((d, i) => d.repeat !== null && d.blue === stats.draws[i + 1]?.blue).length !== w.blue_repeat) return false
  let suffix = 0
  for (const [i, row] of rows.entries()) {
    if (i && gap(rows[i - 1].code, row)) suffix = 0
    suffix = row.resultState === 'verified' && Array.isArray(row.reds) && hasResult(row) ? suffix + 1 : 0
  }
  return w.suffix === suffix &&
    stats.reds.every((b, i) => b.count === w.red_counts[i] && b.omission === w.red_omissions[i]) &&
    stats.blues.every((b, i) => b.count === w.blue_counts[i] && b.omission === w.blue_omissions[i]) &&
    w.draws.every((d, i) => d.code === rows[i].code && d.blue === rows[i].blue &&
      d.reds.every((n, j) => n === rows[i].reds[j]))
}

export function checkHistoryResult(result: HistoryResult, request?: HistoryRequest): boolean {
  if (!result?.query) return false
  const { query, recent, baseline, tools, requests, fallback, boundary_gap } = result
  const { metric, color, number } = query
  const draws = metric === 'draws'
  const tool = draws ? 'get_draws' : baseline ? 'compare_periods' : 'get_statistics'
  if (typeof metric !== 'string' || !Object.hasOwn(metrics, metric) ||
      typeof color !== 'string' || !Object.hasOwn(colors, color) ||
      (number !== null && (color === 'both' || !['frequency', 'omission'].includes(metric) ||
        !number || !within(number, color === 'red' ? 33 : 16))) ||
      (draws && (color !== 'both' || baseline)) || !Array.isArray(tools) || tools.length !== 1 ||
      tools[0] !== tool || ![1, 2].includes(requests) || typeof fallback !== 'boolean' || (!fallback && requests !== 2) ||
      typeof boundary_gap !== 'boolean' || !validSample(recent, draws)) return false
  if (baseline === null) {
    if (query.baseline !== null || boundary_gap) return false
  } else if (!validSample(baseline, false) || query.baseline?.from_issue !== baseline.from_issue ||
      query.baseline.to_issue !== baseline.to_issue || recent.from_issue === baseline.from_issue ||
      (recent.to_issue === baseline.to_issue
        ? boundary_gap || size(recent) >= size(baseline) || recent.verified > baseline.verified
        : recent.from_issue === baseline.to_issue || recent.to_issue === baseline.from_issue ||
          size(recent) + size(baseline) > 100)) return false
  if (!request) return true
  const { query: expected, rows, baseline: earlier } = request
  if (expected.metric !== metric || expected.color !== color || expected.number !== number ||
      expected.baseline?.from_issue !== baseline?.from_issue || expected.baseline?.to_issue !== baseline?.to_issue ||
      !matchesRows(recent, rows)) return false
  if (!baseline) return !earlier
  if (!earlier || !matchesRows(baseline, earlier)) return false
  return baseline.to_issue === recent.to_issue
    ? rows.every((row, i) => row.code === earlier[earlier.length - rows.length + i].code)
    : earlier.at(-1)!.date < rows[0].date && gap(baseline.to_issue, rows[0]) === boundary_gap
}
