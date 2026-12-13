import type { Draw } from '../domain/draw'

export type DrawDataset = {
  history: readonly Draw[]
  next: Draw
  latest: Draw | null
  source: 'offline' | 'sample' | 'snapshot'
  generation: number
  serverNow: string | null
}

export type ReadonlyDataset = Omit<DrawDataset, 'next'> & { next: Draw | null }
