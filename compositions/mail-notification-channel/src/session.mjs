import { spawnSync } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'

const MATERIALS_WAIT_MILLISECONDS = 120_000
const MATERIALS_POLL_MILLISECONDS = 1000
const INVOCATION_TIMEOUT_MILLISECONDS = 60_000
const MAX_ANSWER_BYTES = 256 * 1024 * 1024
const NAMED_REFUSAL = /^Error: ([A-Za-z0-9_-]+)(?::|$)/m
const EVENT_FRAME = 'event'

const machineSessionAt = path => {
  try {
    return JSON.parse(readFileSync(path, 'utf8')).machineSession
  } catch {
    return undefined
  }
}

async function awaitMachineSession(path) {
  const deadline = Date.now() + MATERIALS_WAIT_MILLISECONDS
  for (;;) {
    const machineSession = machineSessionAt(path)
    if (machineSession) return machineSession
    if (Date.now() >= deadline) throw new Error('machine-session-absent')
    await pause(MATERIALS_POLL_MILLISECONDS)
  }
}

const refusalOf = (args, name) => new Error(`sdlc ${args.slice(0, 2).join(' ')}: ${name}`)

const openClient = ({ platformUrl, projectName, branchName }, home) => (args, input) => {
  const { error, status, signal, stdout, stderr } = spawnSync('sdlc', args, {
    cwd: home,
    env: {
      ...process.env,
      HOME: home,
      SDLC_CONFIG_API_URL: platformUrl,
      SDLC_CONFIG_PROJECT: projectName,
      SDLC_CONFIG_BRANCH: branchName,
      SDLC_CONFIG_CREDENTIAL_STORE: 'file',
      SDLC_NON_INTERACTIVE: 'true',
    },
    input,
    encoding: 'utf8',
    timeout: INVOCATION_TIMEOUT_MILLISECONDS,
    maxBuffer: MAX_ANSWER_BYTES,
  })
  if (error) throw refusalOf(args, error.code)
  if (status !== 0) throw refusalOf(args, stderr.match(NAMED_REFUSAL)?.[1] ?? `exit ${status ?? signal}`)
  return stdout
}

const establish = (client, machineSession, home) => {
  const file = join(home, 'machine-session.json')
  try {
    writeFileSync(file, JSON.stringify(machineSession), { mode: 0o600 })
    client(['auth', 'establish-machine-session', file])
  } finally {
    rmSync(file, { force: true })
  }
}

export async function openSession(materialsPath, home) {
  const machineSession = await awaitMachineSession(materialsPath)
  const { projectName, branchName } = machineSession
  const client = openClient(machineSession, home)
  establish(client, machineSession, home)

  const ask = (args, input, read) => {
    const answer = client([...args, '--in', '-'], JSON.stringify(input))
    try {
      return read(answer)
    } catch {
      throw refusalOf(args, 'answer-unreadable')
    }
  }
  const invoke = async (args, input) => ask(args, input, answer => JSON.parse(answer.slice(answer.search(/^\{/m))))
  const openWindow = async (cursor, seconds) => ask(
    ['notification', 'deliver'],
    { ...cursor !== '' && { cursor }, within: { seconds } },
    answer => answer
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line))
      .filter(({ type }) => type === EVENT_FRAME)
      .map(({ data }) => data),
  )

  const { user, active_organization_id: organizationId, memberships } = await invoke(['user', 'read'], {})
  const organization = memberships.find(membership => membership.organization.id === organizationId)?.organization
  if (!organizationId || !organization) throw new Error('organization-undisclosed')

  const { branches } = await invoke(['branch', 'list'], { project_name: projectName, include_deleted: false })
  const branch = branches.find(({ branch_name }) => branch_name === branchName)
  if (!branch) throw new Error('serving-place-absent')

  return {
    identity: user.id,
    organizationId,
    organizationName: organization.name,
    serving: { projectName, branchName, branchId: branch.id, identity: user.id },
    invoke,
    openWindow,
  }
}
