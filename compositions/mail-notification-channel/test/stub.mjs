import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

export const machineSession = {
  clientId: 'client-1',
  refreshHandle: 'example-handle',
  platformUrl: 'https://platform.example.test',
  projectName: 'example-place',
  branchName: 'production',
}

export const answers = {
  'auth establish-machine-session': { stdout: '' },
  'user read': {
    user: { id: 'identity-1' },
    active_organization_id: 'organization-1',
    memberships: [
      { organization: { id: 'organization-2', name: 'Other Example' } },
      { organization: { id: 'organization-1', name: 'Example Organization' } },
    ],
  },
  'branch list': { branches: [{ id: 'branch-2', branch_name: 'preview' }, { id: 'branch-serving', branch_name: 'production' }] },
  'organization read-overview': { members: [{ user_id: 'identity-1', name: 'Dana Okafor' }] },
  'project list': { projects: [{ name: 'example-site', main_system_branch_id: 'branch-main' }, { name: 'example-empty', main_system_branch_id: null }] },
}

const PROGRAM = `#!${process.execPath}
const { appendFileSync, readFileSync, statSync } = require('node:fs')
const { join } = require('node:path')
const args = process.argv.slice(2)
const act = args.slice(0, 2).join(' ')
const establishing = args[0] === 'auth'
const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith('SDLC_CONFIG_') || name === 'SDLC_NON_INTERACTIVE'))
const entry = { act, args, home: process.env.HOME, cwd: process.cwd(), environment }
if (establishing) Object.assign(entry, { credential: JSON.parse(readFileSync(args[2], 'utf8')), mode: statSync(args[2]).mode & 0o777 })
else entry.input = JSON.parse(readFileSync(0, 'utf8'))
appendFileSync(join(__dirname, 'log'), JSON.stringify(entry) + '\\n')
const authored = JSON.parse(readFileSync(join(__dirname, 'answers.json'), 'utf8'))[act] ?? { stderr: 'Error: unanswered', status: 1 }
const answer = authored.byCursor ? { stdout: authored.byCursor[entry.input.cursor] ?? '' } : authored
if (answer.stderr) process.stderr.write(answer.stderr)
process.stdout.write(answer.stdout ?? (answer.status ? '' : JSON.stringify(answer, null, 2)))
process.exitCode = answer.status ?? 0
`

export function openStub(overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'stub-client-'))
  const log = join(root, 'log')
  writeFileSync(join(root, 'sdlc'), PROGRAM)
  chmodSync(join(root, 'sdlc'), 0o700)
  writeFileSync(join(root, 'answers.json'), JSON.stringify({ ...answers, ...overrides }))
  return {
    root,
    path: `${root}${delimiter}${process.env.PATH}`,
    calls: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [],
  }
}

export const refused = stderr => ({ stderr, status: 1 })
