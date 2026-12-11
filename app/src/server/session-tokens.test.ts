// npm run test:unit
// HMAC-signed, expiring bearer tokens for /api/chat. Offline; the clock is injected.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { MAX_AUTH_HEADER_LENGTH, MIN_SECRET_LENGTH, createSessionTokens } from './session-tokens'

const SECRET = 'test-secret-that-is-long-enough-0123456789'
const OTHER_SECRET = 'another-secret-that-is-long-enough-9876543210'

function clock(start = 1_000_000_000_000) {
  const c = { t: start, now: () => c.t }
  return c
}

function req(authorization?: string) {
  const headers = new Headers()
  if (authorization !== undefined) headers.set('authorization', authorization)
  return new Request('https://demo.example/api/chat', { method: 'POST', headers })
}

const b64url = (bytes: Uint8Array | string) =>
  Buffer.from(typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes).toString('base64url')

/** Signs an arbitrary payload segment with the pinned scheme, so tests can forge well-signed tokens. */
async function sign(payloadSegment: string, secret = SECRET) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadSegment)))
  return `${payloadSegment}.${b64url(sig)}`
}

function decodePayload(token: string) {
  return JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8')) as { sub: string; exp: number }
}

describe('createSessionTokens: construction', () => {
  it(`rejects a secret shorter than ${MIN_SECRET_LENGTH} bytes and accepts one exactly that long`, () => {
    assert.throws(() => createSessionTokens({ secret: 'x'.repeat(MIN_SECRET_LENGTH - 1), ttlSeconds: 60 }))
    assert.throws(() => createSessionTokens({ secret: '', ttlSeconds: 60 }))
    assert.doesNotThrow(() => createSessionTokens({ secret: 'x'.repeat(MIN_SECRET_LENGTH), ttlSeconds: 60 }))
  })
  it('rejects a ttl that is not a positive integer', () => {
    assert.doesNotThrow(() => createSessionTokens({ secret: SECRET, ttlSeconds: 1 }))
    for (const ttlSeconds of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => createSessionTokens({ secret: SECRET, ttlSeconds }), String(ttlSeconds))
    }
  })
})

describe('createSessionTokens: issue and authorize', () => {
  it('round-trips the subject through a Bearer header', async () => {
    const c = clock()
    const tokens = createSessionTokens({ secret: SECRET, ttlSeconds: 900, now: c.now })
    const token = await tokens.issue('visitor-123')
    assert.match(token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, 'two base64url segments, header-safe')
    assert.deepEqual(await tokens.authorize(req(`Bearer ${token}`)), { subject: 'visitor-123' })
  })
  it('puts sub and exp (Unix seconds) in the payload', async () => {
    const c = clock(1_700_000_000_500)
    const tokens = createSessionTokens({ secret: SECRET, ttlSeconds: 60, now: c.now })
    const payload = decodePayload(await tokens.issue('abc'))
    assert.equal(payload.sub, 'abc')
    assert.equal(payload.exp, 1_700_000_000 + 60)
  })
  it('accepts the scheme in any case', async () => {
    const tokens = createSessionTokens({ secret: SECRET, ttlSeconds: 60 })
    const token = await tokens.issue('s')
    assert.deepEqual(await tokens.authorize(req(`bearer ${token}`)), { subject: 's' })
    assert.deepEqual(await tokens.authorize(req(`BEARER ${token}`)), { subject: 's' })
  })
  it('keeps non-ASCII subjects intact', async () => {
    const tokens = createSessionTokens({ secret: SECRET, ttlSeconds: 60 })
    assert.deepEqual(await tokens.authorize(req(`Bearer ${await tokens.issue('shopper-é-🐶')}`)), { subject: 'shopper-é-🐶' })
  })
  it('refuses to issue for an empty or oversized subject', async () => {
    const tokens = createSessionTokens({ secret: SECRET, ttlSeconds: 60 })
    await assert.rejects(tokens.issue(''))
    await assert.rejects(tokens.issue('x'.repeat(257)))
  })
})

describe('createSessionTokens: expiry', () => {
  it('is valid until exactly ttl seconds after issue, then rejected', async () => {
    const c = clock(2_000_000_000_000)
    const tokens = createSessionTokens({ secret: SECRET, ttlSeconds: 60, now: c.now })
    const token = await tokens.issue('s')
    c.t += 59_999
    assert.deepEqual(await tokens.authorize(req(`Bearer ${token}`)), { subject: 's' })
    c.t += 1
    assert.equal(await tokens.authorize(req(`Bearer ${token}`)), null)
    c.t += 3_600_000
    assert.equal(await tokens.authorize(req(`Bearer ${token}`)), null)
  })
  it('rejects a correctly signed payload whose exp is in the past', async () => {
    const c = clock(2_000_000_000_000)
    const tokens = createSessionTokens({ secret: SECRET, ttlSeconds: 60, now: c.now })
    const forged = await sign(b64url(JSON.stringify({ sub: 's', exp: 2_000_000_000 - 1 })))
    assert.equal(await tokens.authorize(req(`Bearer ${forged}`)), null)
  })
})

describe('createSessionTokens: tampering and forgery', () => {
  it('rejects a token signed with a different secret', async () => {
    const issuer = createSessionTokens({ secret: OTHER_SECRET, ttlSeconds: 60 })
    const verifier = createSessionTokens({ secret: SECRET, ttlSeconds: 60 })
    assert.equal(await verifier.authorize(req(`Bearer ${await issuer.issue('s')}`)), null)
  })
  it('rejects a payload with a changed subject or extended expiry but the original signature', async () => {
    const tokens = createSessionTokens({ secret: SECRET, ttlSeconds: 60 })
    const token = await tokens.issue('alice')
    const [, sig] = token.split('.')
    const payload = decodePayload(token)
    const asBob = `${b64url(JSON.stringify({ ...payload, sub: 'bob' }))}.${sig}`
    const forever = `${b64url(JSON.stringify({ ...payload, exp: payload.exp + 10 ** 9 }))}.${sig}`
    assert.equal(await tokens.authorize(req(`Bearer ${asBob}`)), null)
    assert.equal(await tokens.authorize(req(`Bearer ${forever}`)), null)
  })
  it('rejects a token with any single character of the signature or payload flipped', async () => {
    const tokens = createSessionTokens({ secret: SECRET, ttlSeconds: 60 })
    const token = await tokens.issue('alice')
    const flip = (s: string, i: number) => s.slice(0, i) + (s[i] === 'A' ? 'B' : 'A') + s.slice(i + 1)
    const dot = token.indexOf('.')
    for (const i of [0, dot - 1, dot + 1, token.length - 2]) {
      assert.equal(await tokens.authorize(req(`Bearer ${flip(token, i)}`)), null, `flipped index ${i}`)
    }
  })
  it('rejects a truncated or empty signature', async () => {
    const tokens = createSessionTokens({ secret: SECRET, ttlSeconds: 60 })
    const token = await tokens.issue('alice')
    assert.equal(await tokens.authorize(req(`Bearer ${token.slice(0, -4)}`)), null)
    assert.equal(await tokens.authorize(req(`Bearer ${token.split('.')[0]}.`)), null)
  })
  it('rejects correctly signed payloads with the wrong shape', async () => {
    const tokens = createSessionTokens({ secret: SECRET, ttlSeconds: 60 })
    const future = Math.floor(Date.now() / 1000) + 600
    const bad = [
      'not json',
      JSON.stringify([1, 2]),
      JSON.stringify(null),
      JSON.stringify({ exp: future }),
      JSON.stringify({ sub: '', exp: future }),
      JSON.stringify({ sub: 42, exp: future }),
      JSON.stringify({ sub: 's' }),
      JSON.stringify({ sub: 's', exp: String(future) }),
      JSON.stringify({ sub: 's', exp: null }),
      // Written by hand: JSON.stringify turns Infinity into null, but JSON.parse reads 1e999 as Infinity.
      '{"sub":"s","exp":1e999}',
    ]
    for (const p of bad) assert.equal(await tokens.authorize(req(`Bearer ${await sign(b64url(p))}`)), null, p)
  })
})

describe('createSessionTokens: malformed Authorization headers', () => {
  it('returns null (never throws) for missing or malformed headers', async () => {
    const tokens = createSessionTokens({ secret: SECRET, ttlSeconds: 60 })
    const good = await tokens.issue('s')
    const cases: (string | undefined)[] = [
      undefined,
      '',
      'Bearer',
      'Bearer ',
      `Basic ${good}`,
      `Token ${good}`,
      good,
      `Bearer ${good} extra`,
      `Bearer ${good}.extra`,
      'Bearer a.b.c',
      'Bearer ...',
      'Bearer %%%.$$$',
      'Bearer .',
    ]
    for (const h of cases) assert.equal(await tokens.authorize(req(h)), null, String(h))
  })
  it('rejects a header over the length limit even when its token is validly signed', async () => {
    const tokens = createSessionTokens({ secret: SECRET, ttlSeconds: 60 })
    const exp = Math.floor(Date.now() / 1000) + 600
    const header = async (padding: number) =>
      `Bearer ${await sign(b64url(JSON.stringify({ sub: 's', exp, pad: 'x'.repeat(padding) })))}`

    const under = await header(1_400)
    assert.ok(under.length <= MAX_AUTH_HEADER_LENGTH)
    assert.deepEqual(await tokens.authorize(req(under)), { subject: 's' }, 'padding alone is not what gets rejected')

    const over = await header(1_500)
    assert.ok(over.length > MAX_AUTH_HEADER_LENGTH)
    assert.equal(await tokens.authorize(req(over)), null)
  })
})
