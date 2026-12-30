import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { compose } from '../src/rendition/compose.mjs'
import { accounts, occurrence } from './world.mjs'

const [directory] = process.argv.slice(2)
const samples = [
  ['notification.filter_declare', { Payload: { name: 'example-witness' } }],
  ['branch.declare', { IntentAuthorID: 'identity-2', Payload: { name: 'preview', project_name: 'example-site', branch_name: 'preview' } }],
  ['repository.push', { AttributionClass: 'environment', Payload: { repository: 'example/site' }, InvocationScope: { branch_id: 'branch-main' } }],
  ['organization.mint_held_identity', { Payload: { body: { label: 'example' } }, Terminal: 'refused' }],
  ['component.declare', { Payload: { name: 'a-component-with-a-very-long-unbroken-name-that-has-nowhere-to-wrap-at-all', project_name: 'example-site', branch_name: 'production' } }],
]
const sample = (index, spacing) => {
  const [kind, overrides] = samples[index % samples.length]
  return occurrence(kind, { ...overrides, TerminalAt: new Date(Date.UTC(2026, 11, 18, 9) + index * spacing).toISOString() })
}
const many = (count, spacing) => Array.from({ length: count }, (_, index) => sample(index, spacing))
const HOUR = 3_600_000
const MINUTE = 60_000

const previews = {
  one: { featured: many(1, HOUR), quiet: {} },
  five: { featured: many(5, 5 * HOUR), quiet: {} },
  thousand: { featured: many(1000, MINUTE), quiet: {} },
  'five-with-quiet': { featured: many(5, 5 * HOUR), quiet: { 'project.read': 41, 'conversation.participants_read': 12, 'artifact.list': 3 } },
}

mkdirSync(directory, { recursive: true })
for (const [name, { featured, quiet }] of Object.entries(previews)) {
  const { html, text } = compose({ featured, quiet, accounts })
  writeFileSync(join(directory, `${name}.html`), html)
  writeFileSync(join(directory, `${name}.txt`), text)
}
