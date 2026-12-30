import { readFileSync } from 'node:fs'
import { countByKind, totalOf } from '../weighting.mjs'
import { describe, describeKind, oneLine } from './phrase.mjs'

const LAYOUT = readFileSync(new URL('layout.html', import.meta.url), 'utf8')
const MAX_SUBJECT = 50
const MAX_PREHEADER = 85
const MAX_ROWS = 40
const MIN_ROWS_BESIDE_ALL_KINDS = 10
const MAX_HTML_BYTES = 95000
const OTHER_KINDS = 'Other kinds'
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

const SANS = "font-family:'Mona Sans','Helvetica Neue',Helvetica,Arial,sans-serif;"
const MONO = "font-family:'Geist Mono',Menlo,Consolas,'Courier New',monospace;"
const WRAP = 'word-break:break-word;overflow-wrap:anywhere;'
const RAIL = 'border-left:2px solid #0B7A75;'
const SECTION = `margin:24px 0 0;${SANS}font-size:14px;line-height:22px;color:#5B6470;${WRAP}`

const escapeHtml = value => value.replace(/[&<>"']/g, character => ENTITIES[character])

const clip = (value, limit) => {
  if (value.length <= limit) return value
  let clipped = ''
  for (const character of value) {
    if (clipped.length + character.length >= limit) break
    clipped += character
  }
  return `${clipped.trimEnd()}…`
}

const twoDigits = value => String(value).padStart(2, '0')
const dayOf = at => `${MONTHS[at.getUTCMonth()]} ${at.getUTCDate()}, ${at.getUTCFullYear()}`
const clockOf = at => `${twoDigits(at.getUTCHours())}:${twoDigits(at.getUTCMinutes())}`
const momentOf = at => `${dayOf(at)}, ${clockOf(at)} UTC`

const subjectOf = events => {
  const more = events.length > 1 ? ` and ${events.length - 1} more` : ''
  return `${clip(events[0].phrase, MAX_SUBJECT - more.length)}${more}`
}

const preheaderOf = (events, organization) => {
  const lead = events.length > 1 ? `${events.length} events in ` : ''
  const span = events.length > 1 ? `${momentOf(events[0].at)} to ${momentOf(events.at(-1).at)}` : momentOf(events[0].at)
  const tail = ` · ${span}`
  return `${lead}${clip(organization, MAX_PREHEADER - lead.length - tail.length)}${tail}`
}

const foldKinds = (counts, kept) => {
  const kinds = Object.entries(counts).sort(([, one], [, other]) => other - one)
  const lines = kinds.slice(0, kept).map(([kind, count]) => ({ count, words: describeKind(kind) }))
  const others = totalOf(Object.fromEntries(kinds.slice(kept)))
  return others > 0 ? [...lines, { count: others, words: OTHER_KINDS }] : lines
}

const daysOf = events => {
  const days = new Map()
  for (const event of events) {
    const day = `${dayOf(event.at)} · UTC`
    days.set(day, [...days.get(day) ?? [], event])
  }
  return [...days]
}

const countText = ({ count, words }) => `${count} × ${words}`
const sumOf = lines => lines.reduce((sum, { count }) => sum + count, 0)
const quietText = quiet => `Quiet activity (${sumOf(quiet)}): ${quiet.map(countText).join(', ')}`

const textOf = ({ headline, reason, days, others, quiet }) => [
  headline,
  ...days.map(([day, events]) => [
    day,
    ...events.map(({ at, phrase, place }) => `${clockOf(at)}  ${phrase}${place ? ` · ${place}` : ''}`),
  ].join('\n')),
  ...others.length ? [['Also happened', ...others.map(countText)].join('\n')] : [],
  ...quiet.length ? [quietText(quiet)] : [],
  `--\n${reason}`,
].join('\n\n')

const dayRow = day => `<tr><td width="52"></td><td class="em-rail em-muted" style="${RAIL}padding:10px 0 6px 16px;${MONO}font-size:12px;line-height:16px;color:#5B6470;">${escapeHtml(day)}</td></tr>`

const eventRow = ({ at, phrase, place }) => {
  const where = place && `<br><span class="em-muted" style="font-size:13px;line-height:18px;color:#5B6470;">${escapeHtml(place)}</span>`
  return `<tr><td class="em-muted" width="52" valign="top" style="width:52px;padding:8px 0;${MONO}font-size:13px;line-height:22px;color:#5B6470;">${clockOf(at)}</td><td class="em-rail em-ink" valign="top" style="${RAIL}padding:8px 0 8px 16px;${SANS}font-size:15px;line-height:22px;color:#14171C;${WRAP}">${escapeHtml(phrase)}${where}</td></tr>`
}

const timelineHtml = days => days.length
  ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:collapse;">${days.map(([day, events]) => dayRow(day) + events.map(eventRow).join('')).join('\n')}</table>`
  : ''

const numberHtml = number => `<span style="${MONO}font-size:13px;">${number}</span>`
const countHtml = ({ count, words }) => `${numberHtml(count)} × ${escapeHtml(words)}`

const othersHtml = others => others.length
  ? `<p class="em-muted em-rule" style="${SECTION}padding-top:16px;border-top:1px solid #D5D9DF;"><span class="em-ink" style="font-weight:600;color:#14171C;">Also happened</span><br>${others.map(countHtml).join('<br>')}</p>`
  : ''

const quietHtml = quiet => quiet.length
  ? `<p class="em-muted em-rule" style="${SECTION}padding-top:16px;border-top:1px solid #D5D9DF;">Quiet activity (${numberHtml(sumOf(quiet))}): ${quiet.map(countHtml).join(', ')}</p>`
  : ''

const htmlOf = ({ subject, preheader, context, headline, reason, days, others, quiet }) => {
  const parts = {
    SUBJECT: escapeHtml(subject),
    PREHEADER: escapeHtml(preheader),
    CONTEXT: escapeHtml(context),
    HEADLINE: escapeHtml(headline),
    TIMELINE: timelineHtml(days),
    OTHERS: othersHtml(others),
    QUIET: quietHtml(quiet),
    REASON: escapeHtml(reason),
  }
  return LAYOUT.replace(/\{\{([A-Z]+)\}\}/g, (_, part) => parts[part])
}

function* extents(rowCount, kindCount) {
  const fewest = Math.min(rowCount, MIN_ROWS_BESIDE_ALL_KINDS)
  for (let rows = rowCount; rows >= fewest; rows -= 1) yield { rows, kinds: kindCount }
  for (let kinds = Math.floor(kindCount / 2); kinds > 0; kinds = Math.floor(kinds / 2)) yield { rows: fewest, kinds }
  for (let rows = fewest; rows >= 0; rows -= 1) yield { rows, kinds: 0 }
}

export function compose({ featured, quiet, accounts }) {
  const organization = oneLine(accounts.organizationName)
  const events = featured
    .map(occurrence => ({ ...describe(occurrence, accounts), occurrence }))
    .sort((one, other) => one.at - other.at)
  const fixed = {
    subject: subjectOf(events),
    preheader: preheaderOf(events, organization),
    context: `Notifications · ${organization}`,
    headline: `${events.length} ${events.length === 1 ? 'event' : 'events'} in ${organization}`,
    reason: `You got this because your notification filters in ${organization} admit these events.`,
  }
  const kindCount = Math.max(Object.keys(countByKind(featured)).length, Object.keys(quiet).length)

  let mail
  for (const { rows, kinds } of extents(Math.min(events.length, MAX_ROWS), kindCount)) {
    const content = {
      ...fixed,
      days: daysOf(events.slice(0, rows)),
      others: foldKinds(countByKind(events.slice(rows).map(({ occurrence }) => occurrence)), kinds),
      quiet: foldKinds(quiet, kinds),
    }
    mail = { subject: fixed.subject, html: htmlOf(content), text: textOf(content) }
    if (Buffer.byteLength(mail.html) <= MAX_HTML_BYTES) break
  }
  return mail
}
