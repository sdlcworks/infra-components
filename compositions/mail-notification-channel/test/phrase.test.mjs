import assert from 'node:assert/strict'
import { test } from 'node:test'
import { describe, describeKind } from '../src/rendition/phrase.mjs'
import { accounts, occurrence } from './world.mjs'

const environment = { AttributionClass: 'environment', IntentAuthorID: '' }
const filter = { name: 'example-witness' }

const phrases = [
  ['notification.filter_declare', { Payload: filter }, 'Dana Okafor declared notification filter “example-witness”'],
  ['notification.filter_declare', { Payload: filter, Terminal: 'refused' }, 'Dana Okafor declared notification filter “example-witness” — refused'],
  ['organization.mint_held_identity', { Payload: { body: { label: 'example' } } }, 'Dana Okafor minted organization held identity “example”'],
  ['foo.bar_baz', {}, 'Dana Okafor · foo bar baz'],
  ['branch.declare', { IntentAuthorID: 'identity-unknown' }, 'member identity declared branch'],
  ['repository.push', { ...environment, Payload: { repository: 'example/site' } }, 'Repository push “example/site”'],
  ['runner.execution-concluded', environment, 'Runner execution concluded'],
  ['releases.withdraw', {}, 'Dana Okafor withdrew release'],
  ['branch.branch_declare', {}, 'Dana Okafor declared branch'],
  ['access.attach', {}, 'Dana Okafor attached access'],
]
for (const [kind, overrides, expected] of phrases) {
  test(expected, () => assert.equal(describe(occurrence(kind, overrides), accounts).phrase, expected))
}

const named = [
  { name: 'example' },
  { body: { name: 'example' } },
  { body: { create: { name: 'example' } } },
  { body: { rename: { new_name: 'example' } } },
  { body: { label: 'example' } },
  { repository: 'example' },
  { tag: 'example' },
  { name: '', tag: 'example' },
]
for (const Payload of named) {
  test(`a name at ${JSON.stringify(Payload)} is quoted`, () => {
    assert.equal(describe(occurrence('branch.declare', { Payload }), accounts).phrase, 'Dana Okafor declared branch “example”')
  })
}

const places = [
  ['project and branch', { Payload: { input: [{ project_name: 'example-site', branch_name: 'preview' }] } }, 'example-site / preview'],
  ['project alone', { Payload: { project_name: 'example-site' } }, 'example-site'],
  ['main branch', { InvocationScope: { branch_id: 'branch-main' } }, 'example-site'],
  ['unknown branch', { InvocationScope: { branch_id: 'abcdefgh-more' } }, 'environment abcdefgh'],
  ['no branch', {}, ''],
  ['no scope or payload', { InvocationScope: null, Payload: null }, ''],
]
for (const [name, overrides, expected] of places) {
  test(`place: ${name}`, () => assert.equal(describe(occurrence('branch.declare', overrides), accounts).place, expected))
}

test('no other payload value is shown', () => {
  const described = describe(occurrence('kv.declare', { Payload: { body: { put: { kv: { x: 's3cr3t' } } } } }), accounts)
  assert.ok(!JSON.stringify(described).includes('s3cr3t'))
})
test('inserted values become one line', () => {
  const Payload = { name: 'a\r\n\u0000b', project_name: 'c\td', branch_name: 'e\n\nf' }
  const { phrase, place } = describe(occurrence('branch.declare', { Payload }), accounts)
  assert.deepEqual([phrase, place], ['Dana Okafor declared branch “a b”', 'c d / e f'])
})
test('an occurrence stands at its end, or at its start while open', () => {
  assert.equal(describe(occurrence('branch.declare'), accounts).at.toISOString(), '2026-12-18T09:00:01.000Z')
  assert.equal(describe(occurrence('branch.declare', { TerminalAt: null }), accounts).at.toISOString(), '2026-12-18T09:00:00.000Z')
})
test('a kind in words', () => assert.equal(describeKind('component.read_ledger'), 'Component read ledger'))
