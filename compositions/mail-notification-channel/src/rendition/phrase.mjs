import { kindOf } from '../hearing.mjs'

const PAST_TENSE = {
  declare: 'declared',
  create: 'created',
  read: 'read',
  list: 'listed',
  attach: 'attached',
  detach: 'detached',
  remove: 'removed',
  rename: 'renamed',
  trigger: 'triggered',
  cancel: 'canceled',
  pause: 'paused',
  resume: 'resumed',
  mint: 'minted',
  revoke: 'revoked',
  invite: 'invited',
  accept: 'accepted',
  decline: 'declined',
  approve: 'approved',
  reject: 'rejected',
  enact: 'enacted',
  withdraw: 'withdrew',
  append: 'appended',
  converge: 'converged',
  attest: 'attested',
  solicit: 'solicited',
  file: 'filed',
  retire: 'retired',
  deliver: 'delivered',
}
const NAME_PATHS = [
  ['name'],
  ['body', 'name'],
  ['body', 'create', 'name'],
  ['body', 'rename', 'new_name'],
  ['body', 'label'],
  ['repository'],
  ['tag'],
]
const MEMBER = 'member'
const REFUSED = 'refused'
const SHORT_ID_LENGTH = 8

export const oneLine = value => value.replace(/[\s\p{Cc}]+/gu, ' ').trim()

const textOf = value => typeof value === 'string' ? oneLine(value) : ''
const wordsOf = value => oneLine(value).split(/[ ._-]+/).filter(Boolean)
const shortId = id => oneLine(id.slice(0, SHORT_ID_LENGTH))
const singular = word => {
  if (/ies$/.test(word)) return word.replace(/ies$/, 'y')
  return /[^su]s$/.test(word) ? word.slice(0, -1) : word
}

export const describeKind = kind => {
  const words = wordsOf(kind).join(' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

const verbIndexOf = words => {
  if (Object.hasOwn(PAST_TENSE, words.at(-1))) return words.length - 1
  return Object.hasOwn(PAST_TENSE, words[0]) ? 0 : -1
}

const actOf = (occurrence, actor) => {
  if (!actor) return describeKind(kindOf(occurrence))
  const { Namespace, Name } = occurrence.EventTypeRef
  const words = wordsOf(Name)
  const verbIndex = verbIndexOf(words)
  if (verbIndex === -1) return `${actor} · ${wordsOf(kindOf(occurrence)).join(' ')}`
  const object = new Set([...wordsOf(Namespace).map(singular), ...words.toSpliced(verbIndex, 1)])
  return `${actor} ${PAST_TENSE[words[verbIndex]]} ${[...object].join(' ')}`
}

const actorOf = ({ AttributionClass, IntentAuthorID }, { members }) => {
  if (AttributionClass !== MEMBER) return ''
  return textOf(members.get(IntentAuthorID)) || `member ${shortId(IntentAuthorID)}`
}

const nameOf = payload => NAME_PATHS
  .map(path => textOf(path.reduce((value, key) => value?.[key], payload)))
  .find(Boolean)

const placeNamedIn = value => {
  if (value === null || typeof value !== 'object') return ''
  const project = textOf(value.project_name)
  if (project) return [project, textOf(value.branch_name)].filter(Boolean).join(' / ')
  for (const inner of Object.values(value)) {
    const place = placeNamedIn(inner)
    if (place) return place
  }
  return ''
}

const placeOf = ({ Payload, InvocationScope }, { projectsByMainBranch }) => {
  const branchId = InvocationScope?.branch_id
  return placeNamedIn(Payload)
    || textOf(projectsByMainBranch.get(branchId))
    || (branchId ? `environment ${shortId(branchId)}` : '')
}

export function describe(occurrence, accounts) {
  const name = nameOf(occurrence.Payload)
  const act = actOf(occurrence, actorOf(occurrence, accounts))
  return {
    phrase: `${act}${name ? ` “${name}”` : ''}${occurrence.Terminal === REFUSED ? ' — refused' : ''}`,
    place: placeOf(occurrence, accounts),
    at: new Date(occurrence.TerminalAt ?? occurrence.DispatchedAt),
  }
}
