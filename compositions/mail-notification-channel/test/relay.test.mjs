import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { relay, samenessOf } from '../src/relay.mjs'

const mail = {
  key: 'example-key',
  sender: 'Example <channel@example.test>',
  mailbox: 'dana@example.test',
  subject: 'Subject',
  html: '<p>Mail</p>',
  text: 'Mail',
  sameness: 'sameness-1',
}
const answering = (status, body) => async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
const failing = error => async () => { throw error }

const outcomes = [
  ['200', answering(200, { id: 'm-1' }), { outcome: 'accepted', messageId: 'm-1' }],
  ['200 unreadable', answering(200, 'nonsense'), { outcome: 'accepted', messageId: '' }],
  ['200 without an id', answering(200, {}), { outcome: 'accepted', messageId: '' }],
  ['409 different body', answering(409, { name: 'invalid_idempotent_request' }), { outcome: 'already-accepted', messageId: '' }],
  ['409 still in flight', answering(409, { name: 'concurrent_idempotent_requests' }), { outcome: 'unknown', messageId: '' }],
  ['409 unreadable', answering(409, 'nonsense'), { outcome: 'unknown', messageId: '' }],
  ...[401, 403, 422, 429].map(status => [String(status), answering(status, {}), { outcome: 'refused', messageId: '' }]),
  ['408', answering(408, {}), { outcome: 'unknown', messageId: '' }],
  ['500', answering(500, {}), { outcome: 'unknown', messageId: '' }],
  ['a rejected fetch', failing(new TypeError('fetch failed')), { outcome: 'unknown', messageId: '' }],
  ['a timeout', failing(new DOMException('late', 'TimeoutError')), { outcome: 'unknown', messageId: '' }],
]
for (const [name, fetch, expected] of outcomes) {
  test(`${name} is ${expected.outcome}`, async () => assert.deepEqual(await relay(mail, fetch), expected))
}

test('the request is exact, and a replay repeats it', async () => {
  const requests = []
  const fetch = async (url, { signal, body, ...rest }) => {
    assert.ok(signal instanceof AbortSignal)
    requests.push({ url, ...rest, body: JSON.parse(body) })
    return new Response('{"id":"m-1"}')
  }
  await relay(mail, fetch)
  await relay(mail, fetch)
  assert.deepEqual(requests[0], {
    url: 'https://api.resend.com/emails',
    method: 'POST',
    headers: {
      Authorization: 'Bearer example-key',
      'Idempotency-Key': 'sameness-1',
      'Content-Type': 'application/json',
      'User-Agent': 'mail-notification-channel',
    },
    body: {
      from: 'Example <channel@example.test>',
      to: ['dana@example.test'],
      subject: 'Subject',
      html: '<p>Mail</p>',
      text: 'Mail',
      headers: { 'X-SDLC-Sameness': 'sameness-1' },
    },
  })
  assert.equal(requests[0].body.headers['X-SDLC-Sameness'], requests[0].headers['Idempotency-Key'])
  assert.deepEqual(requests[1], requests[0])
})
test('sameness follows the identity and the stretch, and nothing else', () => {
  const sameness = samenessOf('identity-1', 'c-0', 'c-1')
  assert.equal(sameness, createHash('sha256').update('identity-1\nc-0\nc-1').digest('hex'))
  assert.equal(samenessOf('identity-1', 'c-0', 'c-1'), sameness)
  const others = [samenessOf('identity-2', 'c-0', 'c-1'), samenessOf('identity-1', 'c-9', 'c-1'), samenessOf('identity-1', 'c-0', 'c-9')]
  assert.equal(new Set([sameness, ...others]).size, 4)
})
