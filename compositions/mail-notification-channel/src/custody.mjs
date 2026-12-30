const DESIGNATION = 'mail-designation'
const CARRIER_KEY = 'mail-carrier-key'
const SENDER = 'mail-sender'
const CUSTODY = 'mail-custody'
const POSITION_PREFIX = 'mail-position-'
const CLAIM_MILLISECONDS = 900_000
const RIVAL_PAUSE_MILLISECONDS = 2000

const parsed = (value, refusal) => {
  try {
    return JSON.parse(value)
  } catch {
    throw new Error(refusal)
  }
}

const isFilled = value => typeof value === 'string' && value !== ''

const isDesignation = value =>
  Array.isArray(value)
  && value.every(entry => isFilled(entry?.identity) && isFilled(entry?.mailbox))
  && new Set(value.map(({ identity }) => identity)).size === value.length

export function openCustody({ read, write }, { holder, now, pause }) {
  const standingClaim = async () => {
    const value = (await read())[CUSTODY]
    return value ? parsed(value, 'custody-malformed') : null
  }
  const isUnexpired = claim => Date.parse(claim.expires_at) > now()

  return {
    async designations() {
      const designations = parsed((await read())[DESIGNATION], 'designation-malformed')
      if (!isDesignation(designations)) throw new Error('designation-malformed')
      return designations
    },
    async context() {
      const values = await read()
      return { key: values[CARRIER_KEY] ?? '', sender: values[SENDER] ?? '' }
    },
    async recall(identity) {
      const record = parsed((await read())[POSITION_PREFIX + identity] ?? '{}', 'position-malformed')
      return { position: record.position ?? '', carried: record.carried ?? {}, prepared: record.prepared ?? null }
    },
    entrust: (identity, record) => write({ [POSITION_PREFIX + identity]: JSON.stringify(record) }),
    async claim() {
      const standing = await standingClaim()
      if (standing && standing.holder !== holder && isUnexpired(standing)) return false
      await write({ [CUSTODY]: JSON.stringify({ holder, expires_at: new Date(now() + CLAIM_MILLISECONDS).toISOString() }) })
      await pause(RIVAL_PAUSE_MILLISECONDS)
      return (await standingClaim())?.holder === holder
    },
    async confirm() {
      const standing = await standingClaim()
      return standing !== null && standing.holder === holder && isUnexpired(standing)
    },
    async release() {
      if ((await standingClaim())?.holder === holder) await write({ [CUSTODY]: '' })
    },
  }
}
