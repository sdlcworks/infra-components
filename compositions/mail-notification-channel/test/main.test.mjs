import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { samenessOf } from '../src/relay.mjs'
import { machineSession, openStub, refused } from './stub.mjs'
import { occurrence } from './world.mjs'

const MAIN = fileURLToPath(new URL('../src/main.mjs', import.meta.url))
const store = {
  values: {
    'mail-designation': JSON.stringify([{ identity: 'identity-1', mailbox: 'dana@example.test' }]),
    'mail-position-identity-1': '{"position":"c-0"}',
  },
}
const news = occurrence('notification.filter_declare', { Payload: { name: 'example-witness' } })
const quiet = occurrence('conversation.list')
const tail = [['c-1', news], ['c-2', quiet]]
  .map(([cursor, event]) => JSON.stringify({ type: 'event', data: { cursor, event } }))
  .join('\n')

const enact = (t, mode, overrides) => {
  const stub = openStub({ 'kv read': store, ...overrides })
  t.after(() => rmSync(stub.root, { recursive: true, force: true }))
  const temporary = join(stub.root, 'temporary')
  const results = join(stub.root, 'results')
  mkdirSync(temporary)
  mkdirSync(results)
  writeFileSync(join(stub.root, 'working-materials.json'), JSON.stringify({ machineSession }))
  writeFileSync(join(stub.root, 'input.json'), JSON.stringify({ mode }))
  const { status, stderr } = spawnSync(process.execPath, [MAIN], {
    encoding: 'utf8',
    env: {
      PATH: stub.path,
      TMPDIR: temporary,
      SDLC_TASK_INPUT_PATH: join(stub.root, 'input.json'),
      SDLC_TASK_OUTPUT_PATH: join(results, 'output.json'),
      SDLC_TASK_RUN_ID: 'holder-1',
      SDLC_WORKING_MATERIALS_ROOT: stub.root,
    },
  })
  const output = join(results, 'output.json')
  return {
    status,
    stderr,
    calls: stub.calls(),
    leftovers: readdirSync(temporary),
    results: readdirSync(results),
    output: existsSync(output) ? JSON.parse(readFileSync(output, 'utf8')) : null,
  }
}

test('a dry enactment writes the contract and nothing else', t => {
  const enacted = enact(t, 'dry', { 'notification deliver': { byCursor: { 'c-0': tail } } })
  assert.equal(enacted.status, 0, enacted.stderr)
  assert.deepEqual(enacted.output, {
    mode: 'dry',
    standing: 'heard',
    hearings: [{
      identity: 'identity-1',
      standing: 'composed',
      admitted: 2,
      featured: 1,
      folded: 1,
      own_carriage: 0,
      carried: 0,
      from: 'c-0',
      position: 'c-0',
      sameness: samenessOf('identity-1', 'c-0', 'c-2'),
      message_id: '',
      featured_occurrences: [news.EventID],
    }],
  })
  assert.deepEqual([enacted.results, enacted.leftovers], [['output.json'], []])
  assert.ok(!enacted.calls.some(({ act }) => act === 'kv declare'))
})
test('a failing tail is written as faulted and exits 1', t => {
  const enacted = enact(t, 'dry', { 'notification deliver': refused('Error: notification_cursor_invalid: s3cr3t') })
  assert.equal(enacted.status, 1)
  assert.equal(enacted.output.hearings[0].standing, 'faulted')
  assert.match(enacted.stderr, /identity-1: sdlc notification deliver: notification_cursor_invalid/)
  assert.ok(!enacted.stderr.includes('s3cr3t'))
  assert.deepEqual([enacted.results, enacted.leftovers], [['output.json'], []])
})
test('another mode exits 1 before any act', t => {
  const enacted = enact(t, 'other')
  assert.deepEqual([enacted.status, enacted.calls, enacted.output, enacted.leftovers], [1, [], null, []])
  assert.match(enacted.stderr, /mode-unknown/)
})
test('a failed session exits 1, names the refusal and leaves no home', t => {
  const enacted = enact(t, 'dry', { 'user read': refused('Error: identity_absent: s3cr3t') })
  assert.deepEqual([enacted.status, enacted.output, enacted.leftovers], [1, null, []])
  assert.equal(enacted.stderr.trim(), 'sdlc user read: identity_absent')
})
