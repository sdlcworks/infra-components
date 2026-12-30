import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { readAccounts } from '../src/accounts.mjs'
import { openSession } from '../src/session.mjs'
import { machineSession, openStub, refused } from './stub.mjs'

const opening = async (t, overrides, materials = { machineSession, other: 'left out' }) => {
  const stub = openStub(overrides)
  const path = process.env.PATH
  process.env.PATH = stub.path
  t.after(() => {
    process.env.PATH = path
    rmSync(stub.root, { recursive: true, force: true })
  })
  const home = mkdtempSync(join(stub.root, 'home-'))
  const materialsPath = join(stub.root, 'materials.json')
  writeFileSync(materialsPath, JSON.stringify(materials))
  return { stub, home, materialsPath, open: () => openSession(materialsPath, home) }
}

test('a session is established from its material alone, which is then gone', async t => {
  const { stub, home, open } = await opening(t)
  const session = await open()
  const [establishing] = stub.calls()
  assert.deepEqual([establishing.act, establishing.credential, establishing.mode], ['auth establish-machine-session', machineSession, 0o600])
  assert.deepEqual(readdirSync(home), [])
  assert.deepEqual([session.identity, session.organizationId, session.organizationName], ['identity-1', 'organization-1', 'Example Organization'])
  assert.deepEqual(session.serving, { projectName: 'example-place', branchName: 'production', branchId: 'branch-serving', identity: 'identity-1' })
})
test('the material is gone when establishing fails', async t => {
  const { home, open } = await opening(t, { 'auth establish-machine-session': refused('Error: session_refused: s3cr3t') })
  await assert.rejects(open(), { message: 'sdlc auth establish-machine-session: session_refused' })
  assert.deepEqual(readdirSync(home), [])
})
test('material that arrives late is awaited', async t => {
  const { materialsPath, open } = await opening(t, {}, {})
  setTimeout(() => writeFileSync(materialsPath, JSON.stringify({ machineSession })), 200)
  assert.equal((await open()).identity, 'identity-1')
})
test('every act stands in the private home and the serving place', async t => {
  const { stub, home, open } = await opening(t)
  await open()
  for (const call of stub.calls()) {
    assert.deepEqual([call.home, call.cwd], [home, home])
    assert.deepEqual(call.environment, {
      SDLC_CONFIG_API_URL: 'https://platform.example.test',
      SDLC_CONFIG_PROJECT: 'example-place',
      SDLC_CONFIG_BRANCH: 'production',
      SDLC_CONFIG_CREDENTIAL_STORE: 'file',
      SDLC_NON_INTERACTIVE: 'true',
    })
  }
  assert.deepEqual(stub.calls().slice(1).map(({ args, input }) => [args, input]), [
    [['user', 'read', '--in', '-'], {}],
    [['branch', 'list', '--in', '-'], { project_name: 'example-place', include_deleted: false }],
  ])
})
test('a notice before the answer is passed over', async t => {
  const { open } = await opening(t, { 'kv declare': { stdout: 'enact it?: true {declared}\n{\n  "declared": true\n}\n' } })
  assert.deepEqual(await (await open()).invoke(['kv', 'declare', '--assent-destructive'], {}), { declared: true })
})
test('an unreadable answer is named without its content', async t => {
  const { open } = await opening(t, { 'kv read': { stdout: '{ s3cr3t' } })
  await assert.rejects((await open()).invoke(['kv', 'read'], {}), { message: 'sdlc kv read: answer-unreadable' })
})
test('a window yields events, and sends a cursor only when there is one', async t => {
  const delivered = { cursor: 'c-1', event: { EventID: 'occurrence-1' } }
  const { stub, open } = await opening(t, { 'notification deliver': { stdout: `{"type":"standing"}\n${JSON.stringify({ type: 'event', data: delivered })}\n` } })
  const session = await open()
  assert.deepEqual(await session.openWindow('', 2), [delivered])
  await session.openWindow('c-0', 3)
  assert.deepEqual(stub.calls().slice(-2).map(({ input }) => input), [{ within: { seconds: 2 } }, { cursor: 'c-0', within: { seconds: 3 } }])
})
test('a refusal is named without its detail', async t => {
  const { open } = await opening(t, { 'project list': refused('notice\nError: project_not_found: s3cr3t\n') })
  await assert.rejects((await open()).invoke(['project', 'list'], {}), { message: 'sdlc project list: project_not_found' })
})
test('an unnamed failure gives its exit status', async t => {
  const { open } = await opening(t, { 'project list': { stderr: 'Error: Something s3cr3t broke\n', status: 3 } })
  await assert.rejects((await open()).invoke(['project', 'list'], {}), { message: 'sdlc project list: exit 3' })
})
test('an undisclosed organization is refused', async t => {
  const { open } = await opening(t, { 'user read': { user: { id: 'identity-1' }, active_organization_id: '', memberships: [] } })
  await assert.rejects(open(), { message: 'organization-undisclosed' })
})
test('an absent serving place is refused', async t => {
  const { open } = await opening(t, { 'branch list': { branches: [] } })
  await assert.rejects(open(), { message: 'serving-place-absent' })
})
test('accounts name members and main branches', async t => {
  const { stub, open } = await opening(t)
  assert.deepEqual(await readAccounts(await open()), {
    organizationName: 'Example Organization',
    members: new Map([['identity-1', 'Dana Okafor']]),
    projectsByMainBranch: new Map([['branch-main', 'example-site']]),
  })
  assert.deepEqual(stub.calls().at(-2).input, { organization_id: 'organization-1' })
})
test('refused accounts are empty', async t => {
  const { open } = await opening(t, { 'organization read-overview': refused('Error: withheld'), 'project list': refused('Error: withheld') })
  assert.deepEqual(await readAccounts(await open()), { organizationName: 'Example Organization', members: new Map(), projectsByMainBranch: new Map() })
})
