import type { Draw } from '../domain/draw'

export type DrawDataset = {
  history: readonly Draw[]
  next: Draw
  latest: Draw | null
  source: 'offline' | 'sample' | 'snapshot'
  generation: number
  serverNow: string | null
  canReplay?: boolean
  cutoffAt?: string
  // Monotonic deadline measured from the start of the status request. Frozen samples have no timer.
  deadline?: number
}

export type ReadonlyDataset = Omit<DrawDataset, 'next'> & { next: Draw | null }
