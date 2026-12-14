import type { Book } from './book'
import { hasResult, type Draw } from './draw'
import { checkSheet, type Hits } from './tickets'

export function sameResult(a: Draw, b: Draw) {
  return a.code === b.code && a.date === b.date && a.resultState === b.resultState &&
    a.resultVersion === b.resultVersion && a.blue === b.blue && a.reds.join() === b.reds.join() &&
    (a.resultCheckedAt === b.resultCheckedAt || (!!a.resultCheckedAt && !!b.resultCheckedAt &&
      Date.parse(a.resultCheckedAt) === Date.parse(b.resultCheckedAt)))
}

// A newer publication can include an older version for one particular issue.
// Keep the last verified revision across a review, without showing it as a result.
// Commit the entire batch only after every row has passed.
export function trackResults(history: readonly Draw[], latest: Draw | null) {
  const verified = new Map<string, Draw>()
  function accept(rows: readonly Draw[], last: Draw | null) {
    const incoming = last ? [...rows, last] : rows
    for (const draw of incoming) {
      const previous = verified.get(draw.code)
      if (!previous || draw.resultState === 'review') continue
      if (!hasResult(draw) || !draw.resultVersion || !previous.resultVersion ||
        draw.resultVersion < previous.resultVersion ||
        (draw.resultVersion === previous.resultVersion && !sameResult(draw, previous)) ||
        (draw.resultCheckedAt && previous.resultCheckedAt &&
          Date.parse(draw.resultCheckedAt) < Date.parse(previous.resultCheckedAt))) return false
    }
    for (const draw of incoming) {
      if (hasResult(draw) && draw.resultVersion) verified.set(draw.code, draw)
    }
    return true
  }
  accept(history, latest)
  return accept
}

type Checked = {
  source: string
  version: number
  draw: Draw
  hits: readonly Hits[]
}

// Scope computed matches to this workspace and the currently visible history.
// A publication, re-render or book reload alone should not trigger another check.
export function createSheetChecker() {
  let cache = new Map<string, Checked>()
  return (books: readonly Book[], history: readonly Draw[]) => {
    const draws = new Map(history.map(draw => [draw.code, draw]))
    const next = new Map<string, Checked>()
    for (const book of books) {
      const draw = draws.get(book.code)
      if (!book.sourceId || !book.picks.length || draw?.resultState !== 'verified' ||
        !draw.resultVersion || !hasResult(draw)) continue
      const previous = cache.get(book.code)
      if (previous && previous.source === book.sourceId && previous.version === book.version &&
        sameResult(previous.draw, draw)) {
        next.set(book.code, previous)
        continue
      }
      const hits = checkSheet(book, draw)
      if (hits) next.set(book.code, { source: book.sourceId, version: book.version, draw, hits })
    }
    cache = next
    return next
  }
}
