import { kindOf } from './hearing.mjs'

const OBSERVATION_VERBS = new Set(['read', 'list'])

export const isQuiet = occurrence => kindOf(occurrence).split(/[._-]/).some(token => OBSERVATION_VERBS.has(token))

export const totalOf = counts => Object.values(counts).reduce((sum, count) => sum + count, 0)

export const countByKind = (occurrences, counted = {}) => {
  const counts = { ...counted }
  for (const occurrence of occurrences) {
    const kind = kindOf(occurrence)
    counts[kind] = (counts[kind] ?? 0) + 1
  }
  return counts
}

export function weigh(occurrences, carried) {
  const featured = occurrences.filter(occurrence => !isQuiet(occurrence))
  const observed = occurrences.filter(isQuiet)
  return { featured, folded: observed.length, quiet: countByKind(observed, carried) }
}
