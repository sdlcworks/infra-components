import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hearTail, kindOf } from '../src/hearing.mjs'
import { isOwnCarriage } from '../src/own-carriage.mjs'
import { occurrence, serving, window } from './world.mjs'

const news = occurrence('notification.filter_declare')
const own = occurrence('user.read')
const isOwn = event => event === own
const at = (cursor, event) => window([cursor, event])[0]

test('a kind is its namespace and name', () => {
  assert.equal(kindOf(occurrence('agent.scope_provision.read')), 'agent.scope_provision.read')
})
test('two barren windows end the hearing, the second one longer', async () => {
  const opened = []
  const windows = [[at('1', news)], [], [at('2', news)], [at('3', own)], []]
  const heard = await hearTail(async (cursor, seconds) => { opened.push([cursor, seconds]); return windows.shift() }, { from: '0' }, isOwn)
  assert.deepEqual(opened, [['0', 2], ['1', 2], ['1', 3], ['2', 2], ['3', 3]])
  assert.deepEqual([heard.position, heard.occurrences.length, heard.ownCarriage, heard.reached], ['3', 2, 1, false])
})
test('a bounded hearing stops at its end', async () => {
  const heard = await hearTail(async () => [at('1', news), at('2', news), at('3', news)], { from: '0', until: '2' }, isOwn)
  assert.deepEqual([heard.position, heard.occurrences.length, heard.reached], ['2', 2, true])
})
test('a bounded hearing may end on own carriage', async () => {
  const heard = await hearTail(async () => [at('1', news), at('2', own), at('3', news)], { from: '0', until: '2' }, isOwn)
  assert.deepEqual([heard.position, heard.occurrences.length, heard.ownCarriage, heard.reached], ['2', 1, 1, true])
})
test('endless news stops at the two thousandth occurrence', async () => {
  let cursor = 0
  const openWindow = async () => Array.from({ length: 300 }, () => at(String(cursor += 1), news))
  const heard = await hearTail(openWindow, { from: '0' }, isOwn)
  assert.deepEqual([heard.position, heard.occurrences.length, heard.reached], ['2000', 2000, false])
})
test('an end that is also the two thousandth occurrence is reached', async () => {
  let cursor = 0
  const openWindow = async () => Array.from({ length: 300 }, () => at(String(cursor += 1), news))
  assert.equal((await hearTail(openWindow, { from: '0', until: '2000' }, isOwn)).reached, true)
})
test('endless single windows stop at thirty', async () => {
  let opened = 0
  const heard = await hearTail(async () => [at(String(opened += 1), news)], { from: '0' }, isOwn)
  assert.deepEqual([opened, heard.position], [30, '30'])
})
test('an unrecorded position is passed on, and an empty tail keeps it', async () => {
  const cursors = []
  const heard = await hearTail(async cursor => { cursors.push(cursor); return [] }, { from: '' }, isOwn)
  assert.deepEqual([cursors, heard.position], [['', ''], ''])
})

const place = { project_name: 'example-place', branch_name: 'production' }
const ownCases = [
  ['the serving branch', occurrence('kv.declare', { InvocationScope: { branch_id: 'branch-serving' } }), true],
  ['the serving place in the payload', occurrence('kv.declare', { Payload: place }), true],
  ['a nested serving place', occurrence('kv.declare', { Payload: { input: [{ target: place }] } }), true],
  ["the channel's own read", occurrence('project.list'), true],
  ['another branch of the same project', occurrence('kv.declare', { Payload: { ...place, branch_name: 'preview' }, InvocationScope: { branch_id: 'branch-2' } }), false],
  ["another member's read", occurrence('project.list', { AuthoritySourceID: 'identity-2' }), false],
  ["the same identity's other act", occurrence('notification.filter_declare'), false],
  ['no scope and no payload', occurrence('kv.declare', { InvocationScope: null, Payload: null }), false],
]
for (const [name, event, expected] of ownCases) {
  test(`own carriage: ${name}`, () => assert.equal(isOwnCarriage(event, serving), expected))
}
for (const kind of ['notification.deliver', 'user.read', 'organization.read_overview', 'branch.list']) {
  test(`own carriage: ${kind}`, () => assert.equal(isOwnCarriage(occurrence(kind), serving), true))
}
