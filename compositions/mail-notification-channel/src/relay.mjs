import { createHash } from 'node:crypto'

const CARRIER_URL = 'https://api.resend.com/emails'
const USER_AGENT = 'mail-notification-channel'
const SAMENESS_HEADER = 'X-SDLC-Sameness'
const TIMEOUT_MILLISECONDS = 10_000
const DIFFERENT_BODY = 'invalid_idempotent_request'
const STATUS_REQUEST_TIMEOUT = 408
const STATUS_CONFLICT = 409
const STATUS_SERVER_FAULT = 500

export const samenessOf = (identity, from, to) =>
  createHash('sha256').update([identity, from, to].join('\n')).digest('hex')

const bodyOf = response => response.json().catch(() => null)

const outcomeOf = async response => {
  if (response.ok) return 'accepted'
  if (response.status === STATUS_CONFLICT) return (await bodyOf(response))?.name === DIFFERENT_BODY ? 'already-accepted' : 'unknown'
  const refused = response.status >= 400 && response.status < STATUS_SERVER_FAULT && response.status !== STATUS_REQUEST_TIMEOUT
  return refused ? 'refused' : 'unknown'
}

export async function relay({ key, sender, mailbox, subject, html, text, sameness }, fetch = globalThis.fetch) {
  let response
  try {
    response = await fetch(CARRIER_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Idempotency-Key': sameness,
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
      },
      body: JSON.stringify({ from: sender, to: [mailbox], subject, html, text, headers: { [SAMENESS_HEADER]: sameness } }),
      signal: AbortSignal.timeout(TIMEOUT_MILLISECONDS),
    })
  } catch {
    return { outcome: 'unknown', messageId: '' }
  }
  const outcome = await outcomeOf(response)
  return { outcome, messageId: outcome === 'accepted' ? (await bodyOf(response))?.id ?? '' : '' }
}
