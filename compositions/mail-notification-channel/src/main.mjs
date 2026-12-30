import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { readAccounts } from './accounts.mjs'
import { hearOnce } from './carry.mjs'
import { openCustody } from './custody.mjs'
import { relay } from './relay.mjs'
import { compose } from './rendition/compose.mjs'
import { openSession } from './session.mjs'

const MODES = ['live', 'dry']
const {
  SDLC_TASK_INPUT_PATH: inputPath,
  SDLC_TASK_OUTPUT_PATH: outputPath,
  SDLC_TASK_RUN_ID: holder,
} = process.env
const materialsRoot = process.env.SDLC_WORKING_MATERIALS_ROOT || '/run/sdlc-task'

const reportFault = (identity, error) => console.error(identity ? `${identity}: ${error.message}` : error.message)

const readMode = () => {
  const { mode } = JSON.parse(readFileSync(inputPath, 'utf8'))
  if (!MODES.includes(mode)) throw new Error('mode-unknown')
  return mode
}

const openStore = ({ invoke, serving }) => {
  const place = { project_name: serving.projectName, branch_name: serving.branchName }
  return {
    read: async () => (await invoke(['kv', 'read'], place)).values,
    write: async kv => { await invoke(['kv', 'declare', '--assent-destructive'], { ...place, body: { op: 'put', put: { kv } } }) },
  }
}

const writeOutput = output => {
  const partial = `${outputPath}.partial`
  writeFileSync(partial, JSON.stringify(output))
  renameSync(partial, outputPath)
}

async function enact() {
  const mode = readMode()
  const home = mkdtempSync(join(tmpdir(), 'mail-notification-channel-'))
  try {
    const session = await openSession(join(materialsRoot, 'working-materials.json'), home)
    const now = Date.now
    const output = await hearOnce({
      mode,
      now,
      custody: openCustody(openStore(session), { holder, now, pause }),
      session,
      serving: session.serving,
      readAccounts: () => readAccounts(session),
      compose,
      relay,
      reportFault,
    })
    writeOutput(output)
    if (output.hearings.some(({ standing }) => standing === 'faulted')) process.exitCode = 1
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

try {
  await enact()
} catch (error) {
  reportFault('', error)
  process.exitCode = 1
}
