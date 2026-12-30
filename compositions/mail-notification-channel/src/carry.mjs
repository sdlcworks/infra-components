import { hearTail } from './hearing.mjs'
import { isOwnCarriage } from './own-carriage.mjs'
import { samenessOf } from './relay.mjs'
import { totalOf, weigh } from './weighting.mjs'

const DRY = 'dry'
const CARRIER_MEMORY_MILLISECONDS = 82_800_000

const settledAt = position => ({ position, carried: {}, prepared: null })

const reportOf = (identity, standing) => ({
  identity,
  standing,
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

async function hear({ identity, mailbox }, { mode, now, custody, session, serving, readAccounts, compose, relay }) {
  const record = await custody.recall(identity)
  const { position: from, prepared } = record
  let kept = record
  let account = {}

  const entrust = async next => {
    if (mode === DRY) return
    await custody.entrust(identity, next)
    kept = next
  }
  const report = standing => ({
    ...reportOf(identity, standing),
    ...account,
    carried: totalOf(kept.carried),
    from,
    position: kept.position,
  })
  const resumePast = async () => {
    await entrust(settledAt(prepared.to))
    return report('fate-unknown')
  }

  if (identity !== session.identity) return report('identity-unheard')
  const isRemembered = prepared && now() - Date.parse(prepared.at) <= CARRIER_MEMORY_MILLISECONDS
  if (prepared && !isRemembered) return resumePast()

  const heard = await hearTail(session.openWindow, { from, until: prepared?.to }, occurrence => isOwnCarriage(occurrence, serving))
  const { featured, folded, quiet } = weigh(heard.occurrences, record.carried)
  account = {
    admitted: heard.occurrences.length + heard.ownCarriage,
    featured: featured.length,
    folded,
    own_carriage: heard.ownCarriage,
    featured_occurrences: featured.map(({ EventID }) => EventID),
  }
  if (prepared && !heard.reached) return resumePast()
  if (featured.length === 0) {
    if (prepared) return resumePast()
    if (heard.position !== from || folded > 0) await entrust({ position: heard.position, carried: quiet, prepared: null })
    return report('quiet')
  }

  const mail = compose({ featured, quiet, accounts: await readAccounts() })
  account.sameness = samenessOf(identity, from, heard.position)
  if (mode === DRY) return report('composed')

  const { key, sender } = await custody.context()
  if (!key || !sender) return report('context-absent')
  if (!await custody.confirm()) return report('custody-held')

  if (!prepared) await entrust({ ...record, prepared: { to: heard.position, at: new Date(now()).toISOString() } })
  const { outcome, messageId } = await relay({ key, sender, mailbox, ...mail, sameness: account.sameness })
  if (outcome === 'accepted' || outcome === 'already-accepted') {
    await entrust(settledAt(heard.position))
    account.message_id = messageId
    return report('mailed')
  }
  if (outcome === 'refused' && !prepared) {
    await entrust(record)
    return report('mail-refused')
  }
  return report('fate-pending')
}

async function hearDesignated(channel) {
  const hearings = []
  for (const designation of await channel.custody.designations()) {
    try {
      hearings.push(await hear(designation, channel))
    } catch (error) {
      channel.reportFault(designation.identity, error)
      hearings.push(reportOf(designation.identity, 'faulted'))
    }
  }
  return { mode: channel.mode, standing: 'heard', hearings }
}

export async function hearOnce(channel) {
  const { mode, custody, reportFault } = channel
  if (mode === DRY) return hearDesignated(channel)
  if (!await custody.claim()) return { mode, standing: 'custody-held', hearings: [] }
  try {
    return await hearDesignated(channel)
  } finally {
    await custody.release().catch(error => reportFault('', error))
  }
}
