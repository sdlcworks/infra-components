import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openCustody } from '../src/custody.mjs'

const NOW = Date.UTC(2026, 11, 18, 9)
const claimOf = (holder, seconds) => JSON.stringify({ holder, expires_at: new Date(NOW + seconds * 1000).toISOString() })

const place = (values = {}, duringPause = () => {}) => {
  const world = { values: { ...values }, writes: [], pauses: [], now: NOW }
  world.custody = openCustody({
    read: async () => ({ ...world.values }),
    write: async kv => { world.writes.push(kv); Object.assign(world.values, kv) },
  }, {
    holder: 'holder-1',
    now: () => world.now,
    pause: async ms => { world.pauses.push(ms); duringPause(world) },
  })
  return world
}

test('an unclaimed place is claimed for fifteen minutes', async () => {
  for (const values of [{}, { 'mail-custody': '' }]) {
    const world = place(values)
    assert.equal(await world.custody.claim(), true)
    assert.deepEqual(world.writes, [{ 'mail-custody': claimOf('holder-1', 900) }])
    assert.deepEqual(world.pauses, [2000])
  }
})
test("another holder's unexpired claim refuses", async () => {
  const world = place({ 'mail-custody': claimOf('holder-2', 1) })
  assert.equal(await world.custody.claim(), false)
  assert.deepEqual(world.writes, [])
})
test('an expired claim and an own claim are taken', async () => {
  for (const standing of [claimOf('holder-2', 0), claimOf('holder-1', 60)]) {
    assert.equal(await place({ 'mail-custody': standing }).custody.claim(), true)
  }
})
test('a rival write during the pause wins and is left in place', async () => {
  const rival = claimOf('holder-2', 900)
  const world = place({}, ({ values }) => { values['mail-custody'] = rival })
  assert.equal(await world.custody.claim(), false)
  await world.custody.release()
  assert.equal(world.values['mail-custody'], rival)
})
test('a claim stands until it expires or is replaced', async () => {
  const world = place()
  assert.equal(await world.custody.confirm(), false)
  await world.custody.claim()
  assert.equal(await world.custody.confirm(), true)
  world.now += 900_000
  assert.equal(await world.custody.confirm(), false)
  world.now = NOW
  world.values['mail-custody'] = claimOf('holder-2', 900)
  assert.equal(await world.custody.confirm(), false)
})
test('release empties an own claim', async () => {
  const world = place()
  await world.custody.claim()
  await world.custody.release()
  assert.equal(world.values['mail-custody'], '')
})
test('a position record is recalled with its defaults', async () => {
  const world = place({ 'mail-position-identity-2': '{"position":"c-1"}' })
  assert.deepEqual(await world.custody.recall('identity-1'), { position: '', carried: {}, prepared: null })
  assert.deepEqual(await world.custody.recall('identity-2'), { position: 'c-1', carried: {}, prepared: null })
})
test('a malformed position record is named without its value', async () => {
  await assert.rejects(place({ 'mail-position-identity-1': 's3cr3t' }).custody.recall('identity-1'), { message: 'position-malformed' })
})
test('entrusting writes one key once', async () => {
  const world = place()
  const record = { position: 'c-2', carried: { 'project.read': 3 }, prepared: { to: 'c-3', at: '2026-12-18T09:00:00.000Z' } }
  await world.custody.entrust('identity-1', record)
  assert.equal(world.writes.length, 1)
  assert.deepEqual(Object.keys(world.writes[0]), ['mail-position-identity-1'])
  assert.deepEqual(await world.custody.recall('identity-1'), record)
})
test('the carriage context is empty where absent', async () => {
  assert.deepEqual(await place().custody.context(), { key: '', sender: '' })
  assert.deepEqual(await place({ 'mail-carrier-key': 'example-key', 'mail-sender': 'channel@example.test' }).custody.context(), { key: 'example-key', sender: 'channel@example.test' })
})
test('designations are read as authored', async () => {
  const designations = [{ identity: 'identity-1', mailbox: 'dana@example.test' }, { identity: 'identity-2', mailbox: 'dana@example.test' }]
  assert.deepEqual(await place({ 'mail-designation': JSON.stringify(designations) }).custody.designations(), designations)
})
const mailbox = 'dana@example.test'
for (const malformed of [
  undefined,
  's3cr3t',
  '{}',
  'null',
  '[null]',
  JSON.stringify([{ identity: 'identity-1' }]),
  JSON.stringify([{ mailbox }]),
  JSON.stringify([{ identity: '', mailbox }]),
  JSON.stringify([{ identity: 'identity-1', mailbox: '' }]),
  JSON.stringify([{ identity: 1, mailbox }]),
  JSON.stringify([{ identity: 'identity-1', mailbox }, { identity: 'identity-1', mailbox }]),
]) {
  test(`malformed designation ${malformed}`, () => {
    return assert.rejects(place(malformed === undefined ? {} : { 'mail-designation': malformed }).custody.designations(), { message: 'designation-malformed' })
  })
}
