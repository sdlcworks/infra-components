const WINDOW_SECONDS = 2
const LONG_WINDOW_SECONDS = 3
const MAX_WINDOWS = 30
const MAX_OCCURRENCES = 2000
const BARREN_WINDOWS_AT_END = 2

export const kindOf = ({ EventTypeRef }) => `${EventTypeRef.Namespace}.${EventTypeRef.Name}`

export async function hearTail(openWindow, { from, until }, isOwn) {
  const occurrences = []
  let position = from
  let ownCarriage = 0
  let barren = 0
  const heard = reached => ({ position, occurrences, ownCarriage, reached })

  for (let opened = 0; opened < MAX_WINDOWS && barren < BARREN_WINDOWS_AT_END; opened += 1) {
    const before = occurrences.length
    for (const { cursor, event } of await openWindow(position, barren > 0 ? LONG_WINDOW_SECONDS : WINDOW_SECONDS)) {
      position = cursor
      if (isOwn(event)) ownCarriage += 1
      else occurrences.push(event)
      if (until !== undefined && cursor === until) return heard(true)
      if (occurrences.length === MAX_OCCURRENCES) return heard(false)
    }
    barren = occurrences.length === before ? barren + 1 : 0
  }
  return heard(false)
}
