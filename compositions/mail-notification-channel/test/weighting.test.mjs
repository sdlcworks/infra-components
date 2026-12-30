import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isQuiet, totalOf, weigh } from '../src/weighting.mjs'
import { occurrence } from './world.mjs'

for (const kind of ['component.read_ledger', 'conversation.participants_read', 'artifact.list', 'agent.scope_provision.read']) {
  test(`${kind} is quiet`, () => assert.equal(isQuiet(occurrence(kind)), true))
}
for (const kind of ['notification.filter_declare', 'runner.readiness_attest', 'playlist.declare']) {
  test(`${kind} is news`, () => assert.equal(isQuiet(occurrence(kind)), false))
}
test('refusal does not change the weight', () => {
  assert.equal(isQuiet(occurrence('project.read', { Terminal: 'refused' })), true)
  assert.equal(isQuiet(occurrence('project.declare', { Terminal: 'refused' })), false)
})
test('the fold adds to carried counts and leaves them unchanged', () => {
  const carried = Object.freeze({ 'project.read': 2, 'artifact.list': 1 })
  const occurrences = ['project.read', 'project.declare', 'user.read', 'project.read'].map(kind => occurrence(kind))
  const { featured, folded, quiet } = weigh(occurrences, carried)
  assert.deepEqual(quiet, { 'project.read': 4, 'artifact.list': 1, 'user.read': 1 })
  assert.equal(featured.length + folded, occurrences.length)
  assert.equal(totalOf(quiet), 6)
  assert.equal(totalOf({}), 0)
})
