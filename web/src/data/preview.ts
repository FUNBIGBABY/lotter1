import sample from '../../../fixtures/preview.json'
import type { Draw } from '../domain/draw'

// Local preview only. The adjustable clock and exceptional scenarios are separate test imports.
export const previewHistory: readonly Draw[] = sample.history
export const previewNext: Draw = sample.next
