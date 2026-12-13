import sample from './preview.json'
import scenarios from './scenarios.json'
import type { Draw } from '../web/src/domain/draw'

// Test-only timeline for the last sample. No official cutoff or result times are implied.
export const events = {
  cutoff: Date.parse(scenarios.events.cutoff),
  delayedPublication: Date.parse(scenarios.events.delayedPublication),
  correction: Date.parse(scenarios.events.correction),
}

const beforeFinal = sample.history.slice(0, -1)
const final = sample.history[sample.history.length - 1]
const pending = { ...final, reds: [], blue: null }
const corrected = { ...final, ...scenarios.correction }

export const resultsWithRetry: readonly Draw[] = [
  { ...final, ...scenarios.invalidResults.redRepeated },
  final,
  { ...final },
]

export const missingIssue: readonly Draw[] = [sample.history[sample.history.length - 3], final]

export function createPreviewClock(initial = events.cutoff - 1) {
  let time = initial
  return {
    now: () => time,
    set(instant: number) {
      time = instant
    },
    snapshot(): { history: readonly Draw[]; next: Draw } {
      if (time < events.cutoff) return { history: beforeFinal, next: pending }
      const result = time < events.delayedPublication ? pending : time < events.correction ? final : corrected
      return { history: [...beforeFinal, result], next: sample.next }
    },
  }
}
