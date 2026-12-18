import { digits } from './chart'
import type { TrendQuery } from './trendQuery'
import { historyMatches, type BallStats, type Heat, type HistoryMatches, type TrendStats } from './trendStats'

export function bounds(stats: TrendStats) {
  return [
    stats.skipped && `跳过 ${stats.skipped} 期未核实或无效开奖`,
    stats.gaps && `范围内有 ${stats.gaps} 处断档`,
  ].filter(Boolean).join('，')
}

export function omission(ball: BallStats) {
  return ball.omission == null ? '未知' : (ball.exact ? '' : '至少 ') + ball.omission + ' 期'
}

export function ballInfo(color: 'red' | 'blue', ball: BallStats) {
  const last = ball.lastCode ? '样本内最近一次开出为 ' + ball.lastCode + ' 期' : '范围内未见开出'
  return `${color === 'red' ? '红球' : '蓝球'} ${digits(ball.number)} 开出 ${ball.count} 次，当前遗漏 ${omission(ball)}。\n${last}。`
}

function list(numbers: number[]) {
  return numbers.slice(0, 4).map(digits).join('、') + (numbers.length > 4 ? ' 等 ' + numbers.length + ' 个' : '')
}

export function extremes(label: string, balls: BallStats[], heat: Heat) {
  if (heat.equal) return `${label}开出次数相同，均为 ${balls[0].count} 次。`
  const { hot, cold } = heat
  return `${label}最多为 ${list(hot)}（${balls[hot[0] - 1].count} 次），最少为 ${list(cold)}（${balls[cold[0] - 1].count} 次）。`
}

function longest(label: string, balls: BallStats[]) {
  if (balls[0].omission === null) return label + '当前遗漏未知，末期缺少已核实的开奖。'
  const highest = Math.max(...balls.map(ball => ball.omission!))
  const group = balls.filter(ball => ball.omission === highest)
  return label + '遗漏最长的有 ' + list(group.map(ball => ball.number)) + '，' + omission(group[0]) + '。'
}

export function matchInfo(matches: HistoryMatches) {
  const { exact, best, maxHits } = matches
  if (exact.length) return `已核实样本中有 ${exact.length} 期完全相同（6 红 + 1 蓝），最近一次是 ${exact[0].draw.code} 期。`
  if (!maxHits) return '已核实样本中没有同色重合的号码。'
  const { draw, reds, blue } = best[0]
  return `已核实样本中没有完全相同的号码。最多重合 ${maxHits} 球${best.length > 1 ? '（共 ' + best.length + ' 期）' : ''}，${draw.code} 期重合 ${reds.length} 红、${Number(blue)} 蓝。`
}

export function trendAnswer(query: TrendQuery, stats: TrendStats) {
  const { summary, draws, reds, blues, redHeat, blueHeat } = stats
  if (!summary) return '所选范围没有可用的已核实开奖，请调整范围。'
  const { kind, color, ball, metric, ticket } = query
  if (kind === 'frequency' && query.pair) {
    const { red, blue } = query.pair
    return '红球 ' + digits(red) + ' 开出 ' + reds[red - 1].count + ' 次，蓝球 ' + digits(blue) +
      ' 开出 ' + blues[blue - 1].count + ' 次。每期从 33 个红球中开出 6 个，从 16 个蓝球中开出 1 个。' +
      '两种球的抽取比例不同，短期次数也会波动。过去的热号不代表下期更容易开出。'
  }
  if (kind === 'overlap' && ticket) {
    const matches = historyMatches(stats, ticket)
    return matches ? matchInfo(matches) : '请核对这注号码。'
  }
  if (kind === 'draws') {
    const row = draws[0]
    return `最近一条已核实开奖为 ${row.code} 期（${row.date}），红球和值 ${row.sum}，奇偶比 ${row.odd}∶${row.even}。`
  }
  if (ball) return ballInfo(ball.color, (ball.color === 'red' ? reds : blues)[ball.number - 1])
  const sums = `红球和值 ${summary.minSum}–${summary.maxSum}，平均 ${summary.averageSum.toFixed(2)}。`
  if (kind === 'shape') {
    const spans = draws.map(d => d.reds[5] - d.reds[0])
    const average = spans.reduce((a, b) => a + b, 0) / spans.length
    const metrics = {
      span: '跨度 ' + Math.min(...spans) + '–' + Math.max(...spans) + '，平均 ' + average.toFixed(2) + '。',
      sum: sums, odd: `奇偶比 ${summary.odd}∶${summary.even}。`,
      size: `小大比 ${summary.small}∶${summary.large}（01–16 为小）。`,
      zone: '三区比 ' + summary.zones.join('∶') + '。',
      consecutive: `有 ${summary.consecutiveDraws} 期出现连号。`,
      repeat: summary.comparableDraws
        ? `${summary.comparableDraws} 对可比较的相邻期中，${summary.repeatDraws} 对出现重号。` : '范围内没有可比较的相邻期。',
    }
    return metric ? (metric === 'sum' ? '' : '红球 · ') + metrics[metric] : Object.values(metrics).join('')
  }
  const describe = kind === 'omission' ? longest : extremes
  return [
    color !== 'blue' && describe('红球', reds, redHeat),
    color !== 'red' && describe('蓝球', blues, blueHeat),
    kind === 'overview' && sums,
  ].filter(Boolean).join('\n')
}
