import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hearOnce } from '../src/carry.mjs'
import { openCustody } from '../src/custody.mjs'
import { samenessOf } from '../src/relay.mjs'
import { compose } from '../src/rendition/compose.mjs'
import { accounts, occurrence, serving, window } from './world.mjs'

const NOW = Date.UTC(2026, 11, 18, 9)
const POSITION_PREFIX = 'mail-position-'
const minutesAgo = minutes => new Date(NOW - minutes * 60_000).toISOString()
const news = () => occurrence('notification.filter_declare', { Payload: { name: 'example-witness' } })
const quiet = () => occurrence('project.read', { AuthoritySourceID: 'identity-2' })
const own = () => occurrence('user.read')
const designated = [{ identity: 'identity-1', mailbox: 'dana@example.test' }]
const settledAt = position => ({ position, carried: {}, prepared: null })

function world({
  mode = 'live',
  record = { position: 'c-0' },
  designation = designated,
  tail = window(['c-1', news()], ['c-2', quiet()], ['c-3', own()]),
  outcome,
  failWriteAfterRelay = false,
  values = {},
  openWindow,
  duringRelay = () => {},
  duringAccounts = () => {},
} = {}) {
  const w = { log: [], relayed: [], faults: [], cursors: [], windowsOpened: 0, tail, outcome, failing: failWriteAfterRelay }
  w.values = {
    'mail-designation': JSON.stringify(designation),
    'mail-carrier-key': 'example-key',
    'mail-sender': 'channel@example.test',
    ...record && { [`${POSITION_PREFIX}identity-1`]: JSON.stringify(record) },
    ...values,
  }
  w.record = identity => JSON.parse(w.values[POSITION_PREFIX + identity] ?? 'null')
  w.heal = () => { w.failing = false }
  w.steps = () => w.log.filter(([key]) => key !== 'mail-custody')
  const accepted = new Map()
  const now = () => NOW
  w.channel = {
    mode,
    now,
    custody: openCustody({
      read: async () => ({ ...w.values }),
      write: async kv => {
        if (w.failing && w.relayed.length > 0) throw new Error('sdlc kv declare: unavailable')
        for (const [key, value] of Object.entries(kv)) w.log.push([key, key.startsWith(POSITION_PREFIX) ? JSON.parse(value) : value])
        Object.assign(w.values, kv)
      },
    }, { holder: 'holder-1', now, pause: async () => {} }),
    session: {
      identity: 'identity-1',
      openWindow: async (cursor, seconds) => {
        w.windowsOpened += 1
        w.cursors.push(cursor)
        if (openWindow) return openWindow(cursor, seconds)
        return w.tail.slice(w.tail.findIndex(delivered => delivered.cursor === cursor) + 1)
      },
    },
    serving,
    readAccounts: async () => { duringAccounts(w); return accounts },
    compose,
    relay: async mail => {
      w.relayed.push(mail)
      w.log.push(['relay', mail.sameness])
      duringRelay(w)
      if (w.outcome) return { outcome: w.outcome, messageId: '' }
      if (!accepted.has(mail.sameness)) accepted.set(mail.sameness, `m-${accepted.size + 1}`)
      return { outcome: 'accepted', messageId: accepted.get(mail.sameness) }
    },
    reportFault: (identity, error) => w.faults.push([identity, error.message]),
  }
  return w
}

const hear = async w => {
  const output = await hearOnce(w.channel)
  for (const { admitted, featured, folded, own_carriage, featured_occurrences } of output.hearings) {
    assert.equal(admitted, featured + folded + own_carriage)
    assert.equal(featured_occurrences.length, featured)
  }
  return output
}
const position = record => [`${POSITION_PREFIX}identity-1`, record]
const preparedTo = to => ({ position: 'c-0', carried: {}, prepared: { to, at: minutesAgo(5) } })
const sameness = samenessOf('identity-1', 'c-0', 'c-3')
const preparedNow = { position: 'c-0', carried: {}, prepared: { to: 'c-3', at: new Date(NOW).toISOString() } }

test('an accepted mail is prepared, relayed and settled, in that order', async () => {
  const w = world()
  const output = await hear(w)
  assert.deepEqual(output, {
    mode: 'live',
    standing: 'heard',
    hearings: [{
      identity: 'identity-1',
      standing: 'mailed',
      admitted: 3,
      featured: 1,
      folded: 1,
      own_carriage: 1,
      carried: 0,
      from: 'c-0',
      position: 'c-3',
      sameness,
      message_id: 'm-1',
      featured_occurrences: [w.tail[0].event.EventID],
    }],
  })
  assert.deepEqual(w.steps(), [position(preparedNow), ['relay', sameness], position(settledAt('c-3'))])
  assert.equal(w.relayed[0].mailbox, 'dana@example.test')
  assert.equal(w.values['mail-custody'], '')
})
test('an already accepted mail settles as mailed', async () => {
  const w = world({ record: preparedTo('c-3'), outcome: 'already-accepted' })
  const { hearings: [hearing] } = await hear(w)
  assert.deepEqual([hearing.standing, hearing.message_id, hearing.position], ['mailed', '', 'c-3'])
  assert.deepEqual(w.steps(), [['relay', sameness], position(settledAt('c-3'))])
})
test('a refused first attempt withdraws its preparation', async () => {
  const w = world({ record: { position: 'c-0', carried: { 'project.read': 4 } }, outcome: 'refused' })
  const { hearings: [hearing] } = await hear(w)
  assert.deepEqual([hearing.standing, hearing.from, hearing.position, hearing.carried], ['mail-refused', 'c-0', 'c-0', 4])
  assert.deepEqual(w.steps(), [
    position({ ...preparedNow, carried: { 'project.read': 4 } }),
    ['relay', sameness],
    position({ position: 'c-0', carried: { 'project.read': 4 }, prepared: null }),
  ])
})
test('a refused replay keeps its preparation', async () => {
  const w = world({ record: { position: 'c-0', carried: {}, prepared: { to: 'c-2', at: minutesAgo(5) } }, outcome: 'refused' })
  const { hearings: [hearing] } = await hear(w)
  assert.equal(hearing.standing, 'fate-pending')
  assert.deepEqual(w.record('identity-1').prepared.to, 'c-2')
  assert.deepEqual(w.steps(), [['relay', samenessOf('identity-1', 'c-0', 'c-2')]])
})
test('an unknown outcome keeps its preparation, first or again', async () => {
  const w = world({ outcome: 'unknown' })
  assert.equal((await hear(w)).hearings[0].standing, 'fate-pending')
  assert.deepEqual(w.steps(), [position(preparedNow), ['relay', sameness]])
  w.tail.push(...window(['c-4', news()]))
  const { hearings: [again] } = await hear(w)
  assert.deepEqual([again.standing, again.position, again.featured], ['fate-pending', 'c-0', 1])
  assert.deepEqual(w.steps().slice(2), [['relay', sameness]])
})
test('an interruption after acceptance does not tell twice', async () => {
  const w = world({ failWriteAfterRelay: true })
  assert.equal((await hear(w)).hearings[0].standing, 'faulted')
  w.heal()
  assert.equal((await hear(w)).hearings[0].standing, 'mailed')
  assert.equal(new Set(w.relayed.map(mail => mail.sameness)).size, 1)
})
test('an identity the session does not hear as is never heard or mailed', async () => {
  const w = world({ designation: [{ identity: 'identity-2', mailbox: 'second@example.test' }] })
  assert.equal((await hear(w)).hearings[0].standing, 'identity-unheard')
  assert.deepEqual([w.windowsOpened, w.relayed.length], [0, 0])
  assert.deepEqual(w.steps(), [])
})
test('a preparation the carrier may have forgotten is resumed past unheard', async () => {
  const w = world({ record: { ...preparedTo('c-3'), carried: { 'project.read': 1 }, prepared: { to: 'c-3', at: minutesAgo(23 * 60 + 1) } } })
  const { hearings: [hearing] } = await hear(w)
  assert.deepEqual([hearing.standing, hearing.from, hearing.position, hearing.carried, hearing.sameness], ['fate-unknown', 'c-0', 'c-3', 0, ''])
  assert.equal(w.windowsOpened, 0)
  assert.deepEqual(w.steps(), [position(settledAt('c-3'))])
})
test('a preparation just inside the memory of the carrier is replayed', async () => {
  const w = world({ record: { ...preparedTo('c-3'), prepared: { to: 'c-3', at: minutesAgo(23 * 60) } } })
  assert.equal((await hear(w)).hearings[0].standing, 'mailed')
})
test('a preparation whose end is not heard again is resumed past', async () => {
  const w = world({ record: preparedTo('c-9') })
  const { hearings: [hearing] } = await hear(w)
  assert.deepEqual([hearing.standing, hearing.position], ['fate-unknown', 'c-9'])
  assert.deepEqual(w.steps(), [position(settledAt('c-9'))])
})
test('a preparation that no longer features anything is resumed past', async () => {
  const w = world({ record: preparedTo('c-1'), tail: window(['c-1', quiet()]) })
  assert.equal((await hear(w)).hearings[0].standing, 'fate-unknown')
  assert.deepEqual(w.steps(), [position(settledAt('c-1'))])
})
test('quiet counts wait for the next mail and are cleared by it', async () => {
  const w = world({ tail: window(['c-1', quiet()], ['c-2', quiet()]) })
  const { hearings: [first] } = await hear(w)
  assert.deepEqual([first.standing, first.position, first.carried, first.folded], ['quiet', 'c-2', 2, 2])
  assert.deepEqual(w.steps(), [position({ position: 'c-2', carried: { 'project.read': 2 }, prepared: null })])
  w.tail.push(...window(['c-3', quiet()], ['c-4', news()]))
  const { hearings: [second] } = await hear(w)
  assert.deepEqual([second.standing, second.folded, second.carried], ['mailed', 1, 0])
  assert.match(w.relayed[0].text, /Quiet activity \(3\): 3 × Project read/)
  assert.deepEqual(w.record('identity-1'), settledAt('c-4'))
})
test('a stretch of own carriage alone advances the position', async () => {
  const w = world({ tail: window(['c-1', own()]) })
  const { hearings: [hearing] } = await hear(w)
  assert.deepEqual([hearing.standing, hearing.position, hearing.own_carriage], ['quiet', 'c-1', 1])
})
test('an unrecorded position opens at the head and is not recorded from silence', async () => {
  const w = world({ record: null, tail: [] })
  const { hearings: [hearing] } = await hear(w)
  assert.deepEqual([hearing.standing, hearing.from, hearing.position], ['quiet', '', ''])
  assert.equal(w.cursors[0], '')
  assert.equal(w.record('identity-1'), null)
})
for (const missing of ['mail-carrier-key', 'mail-sender']) {
  test(`without ${missing} nothing is prepared or relayed`, async () => {
    const w = world({ values: { [missing]: '' } })
    const { hearings: [hearing] } = await hear(w)
    assert.deepEqual([hearing.standing, hearing.position], ['context-absent', 'c-0'])
    assert.deepEqual(w.steps(), [])
  })
}
test('custody lost before relaying stops the relay', async () => {
  const rival = JSON.stringify({ holder: 'holder-2', expires_at: new Date(NOW + 1000).toISOString() })
  const w = world({ duringAccounts: ({ values }) => { values['mail-custody'] = rival } })
  const { standing, hearings: [hearing] } = await hear(w)
  assert.deepEqual([standing, hearing.standing, hearing.position], ['heard', 'custody-held', 'c-0'])
  assert.deepEqual(w.steps(), [])
  assert.equal(w.values['mail-custody'], rival)
})
test('custody held elsewhere hears nothing', async () => {
  const w = world({ values: { 'mail-custody': JSON.stringify({ holder: 'holder-2', expires_at: new Date(NOW + 1000).toISOString() }) } })
  assert.deepEqual(await hear(w), { mode: 'live', standing: 'custody-held', hearings: [] })
  assert.deepEqual([w.windowsOpened, w.log], [0, []])
})
test('a dry hearing composes and leaves everything as it was', async () => {
  const w = world({ mode: 'dry', record: { position: 'c-0', carried: { 'project.read': 2 } } })
  const { mode, hearings: [hearing] } = await hear(w)
  assert.deepEqual([mode, hearing.standing, hearing.position, hearing.carried, hearing.sameness], ['dry', 'composed', 'c-0', 2, sameness])
  assert.deepEqual([w.log, w.relayed], [[], []])
})
test('a dry hearing settles nothing', async () => {
  const old = { position: 'c-0', carried: { 'project.read': 2 }, prepared: { to: 'c-3', at: minutesAgo(2000) } }
  for (const [options, standing] of [[{ record: old }, 'fate-unknown'], [{ tail: window(['c-1', quiet()]) }, 'quiet']]) {
    const w = world({ mode: 'dry', ...options })
    const { hearings: [hearing] } = await hear(w)
    assert.deepEqual([hearing.standing, hearing.from, hearing.position], [standing, 'c-0', 'c-0'])
    assert.deepEqual([w.log, w.relayed], [[], []])
  }
})
test('one faulted hearing leaves the next one carried', async () => {
  const w = world({
    designation: [{ identity: 'identity-2', mailbox: 'second@example.test' }, ...designated],
    values: { 'mail-position-identity-2': 'nonsense' },
  })
  const { hearings: [faulted, carried] } = await hear(w)
  assert.deepEqual(faulted, {
    identity: 'identity-2',
    standing: 'faulted',
    admitted: 0,
    featured: 0,
    folded: 0,
    own_carriage: 0,
    carried: 0,
    from: '',
    position: '',
    sameness: '',
    message_id: '',
    featured_occurrences: [],
  })
  assert.equal(carried.standing, 'mailed')
  assert.deepEqual(w.faults, [['identity-2', 'position-malformed']])
})
test('a failed release keeps the output', async () => {
  const w = world({ outcome: 'unknown', failWriteAfterRelay: true })
  assert.equal((await hear(w)).hearings[0].standing, 'fate-pending')
  assert.deepEqual(w.faults, [['', 'sdlc kv declare: unavailable']])
})
test('a malformed designation is thrown and custody is released', async () => {
  const w = world({ values: { 'mail-designation': '{}' } })
  await assert.rejects(hearOnce(w.channel), { message: 'designation-malformed' })
  assert.equal(w.values['mail-custody'], '')
})
test('the output names no mailbox, member, subject or key', async () => {
  const w = world()
  const serialized = JSON.stringify(await hear(w))
  for (const secret of ['dana@example.test', 'Dana Okafor', 'example-key', w.relayed[0].subject]) assert.ok(!serialized.includes(secret))
})
