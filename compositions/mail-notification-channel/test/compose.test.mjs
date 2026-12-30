import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compose } from '../src/rendition/compose.mjs'
import { accounts, occurrence } from './world.mjs'

const MAX_HTML_BYTES = 95000
const named = (name, overrides) => occurrence('branch.declare', { Payload: { name }, ...overrides })
const minute = index => ({ TerminalAt: new Date(Date.UTC(2026, 11, 18, 9, index)).toISOString() })
const thousand = Array.from({ length: 1000 }, (_, index) => occurrence(index % 3 ? 'branch.declare' : 'task.trigger', minute(index)))
const listedRows = text => (text.match(/^\d\d:\d\d {2}/gm) ?? []).length
const alsoHappened = text => [...text.matchAll(/^(\d+) × /gm)].reduce((sum, [, count]) => sum + Number(count), 0)
const quietListed = text => [...(text.match(/^Quiet activity .*$/m)?.[0] ?? '').matchAll(/(\d+) × /g)].reduce((sum, [, count]) => sum + Number(count), 0)
const preheaderOf = html => html.match(/<div style="display:none[^>]*>([^&]*)/)[1].trim()

test('a hostile name stays text and the subject stays one line', () => {
  const { subject, html } = compose({ featured: [named('<img src=x onerror=alert(1)>\r\nBcc: x')], quiet: {}, accounts })
  assert.ok(!html.includes('<img')); assert.ok(html.includes('&lt;img')); assert.ok(!/[\r\n]/.test(subject))
})
test('a thousand featured occurrences are all accounted for', () => {
  const { html, text } = compose({ featured: thousand, quiet: { 'project.read': 7 }, accounts })
  assert.ok(Buffer.byteLength(html) <= MAX_HTML_BYTES)
  assert.equal(listedRows(text), 40)
  assert.equal(listedRows(text) + alsoHappened(text), 1000)
  assert.match(text, /Quiet activity \(7\): 7 × Project read/)
})
for (const count of [1, 5]) {
  test(`the subject and preheader of ${count} stay short`, () => {
    const featured = Array.from({ length: count }, (_, index) => named('n'.repeat(200), minute(index)))
    const { subject, html } = compose({ featured, quiet: {}, accounts: { ...accounts, organizationName: 'o'.repeat(200) } })
    assert.ok(subject.length <= 50, subject)
    assert.ok(preheaderOf(html).length <= 85, preheaderOf(html))
    assert.match(preheaderOf(html), /Dec 18, 2026, 09:0\d UTC$/)
    if (count > 1) assert.match(subject, /… and 4 more$/)
  })
}
test('a thousand distinct long kinds fit with their totals intact', () => {
  const featured = Array.from({ length: 1000 }, (_, index) => occurrence(`example.${'long_'.repeat(30)}${index}`, minute(index)))
  const quiet = Object.fromEntries(Array.from({ length: 1000 }, (_, index) => [`example.read_${'long_'.repeat(30)}${index}`, 2]))
  const { html, text } = compose({ featured, quiet, accounts })
  assert.ok(Buffer.byteLength(html) <= MAX_HTML_BYTES)
  assert.ok(listedRows(text) > 0)
  assert.equal(listedRows(text) + alsoHappened(text), 1000)
  assert.equal(quietListed(text), 2000)
  assert.match(text, /Other kinds/)
  assert.match(html, /Other kinds/)
})
test('one enormous name does not enlarge the mail', () => {
  const { html, text } = compose({ featured: [named('n'.repeat(200000))], quiet: {}, accounts })
  assert.ok(Buffer.byteLength(html) <= MAX_HTML_BYTES)
  assert.equal(listedRows(text) + alsoHappened(text), 1)
})
test('nothing unfilled, no link, image or core identity, with and without accounts', () => {
  const empty = { organizationName: 'Example Organization', members: new Map(), projectsByMainBranch: new Map() }
  for (const known of [accounts, empty]) {
    const { html, text } = compose({ featured: thousand.slice(0, 5), quiet: { 'project.read': 1 }, accounts: known })
    for (const part of [html, text]) assert.ok(!/\{\{|undefined|null/.test(part))
    assert.ok(!/<img|<a |sdlc\.works/i.test(html))
  }
})
test('a name that looks like a template stays as written', () => {
  const { html } = compose({ featured: [named('$& {{REASON}}')], quiet: {}, accounts })
  assert.ok(html.includes('“$&amp; {{REASON}}”'))
})
test('the timeline runs oldest first under one heading per day', () => {
  const later = named('later', { TerminalAt: '2026-12-19T01:02:00Z' })
  const { subject, text } = compose({ featured: [later, named('earlier')], quiet: {}, accounts })
  assert.equal(subject, 'Dana Okafor declared branch “earlier” and 1 more')
  assert.equal(text, [
    '2 events in Example Organization',
    '',
    'Dec 18, 2026 · UTC',
    '09:00  Dana Okafor declared branch “earlier”',
    '',
    'Dec 19, 2026 · UTC',
    '01:02  Dana Okafor declared branch “later”',
    '',
    '--',
    'You got this because your notification filters in Example Organization admit these events.',
  ].join('\n'))
})
test('kinds are listed largest first', () => {
  const { text } = compose({ featured: [named('one')], quiet: { 'project.read': 1, 'artifact.list': 12 }, accounts })
  assert.match(text, /^1 event in Example Organization$/m)
  assert.match(text, /^Quiet activity \(13\): 12 × Artifact list, 1 × Project read$/m)
})
