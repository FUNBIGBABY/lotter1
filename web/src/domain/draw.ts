export type Draw = {
  code: string
  date: string
  previousCode: string | null
  gapBefore?: boolean
  resultState?: 'pending' | 'verified' | 'review'
  resultVersion?: number
  resultCheckedAt?: string
  reds: readonly number[]
  blue: number | null
}

// The view connects red numbers by rank. Only strictly ascending results have a unique rank per ball.
export function hasResult(draw: Draw): draw is Draw & { blue: number } {
  if (draw.resultState && draw.resultState !== 'verified') return false
  if (draw.blue === null || !Number.isInteger(draw.blue) || draw.blue < 1 || draw.blue > 16) {
    return false
  }
  if (draw.reds.length !== 6) return false
  let previous = 0
  for (const red of draw.reds) {
    if (!Number.isInteger(red) || red <= previous || red > 33) return false
    previous = red
  }
  return true
}

export function canConnect(from: Draw, to: Draw): boolean {
  return !to.gapBefore && from.code !== to.code && from.code === to.previousCode && hasResult(from) && hasResult(to)
}
