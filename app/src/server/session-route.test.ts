// npm run test:unit
// POST /api/session: who gets a token, how many, and that the chat gate accepts it. Offline.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createAuth, getAuth, SESSION_REQUESTS_PER_MINUTE, type Auth, type Env } from './auth'

const WEB = 'https://demo.example'
const SECRET = 'test-secret-that-is-at-least-32-bytes-long'
const MINUTE = 60_000

function setup(env: Env = {}) {
  const clock = { t: 1_800_000_000_000 }
  const logged = { warn: [] as string[], error: [] as string[] }
  const auth = createAuth(
    { NODE_ENV: 'production', SESSION_SECRET: SECRET, PUBLIC_ORIGIN: WEB, ...env },
    { now: () => clock.t, log: { warn: (m) => void logged.warn.push(String(m)), error: (m) => void logged.error.push(String(m)) } },
  )
  return { auth, clock, logged }
}

function ask(auth: Auth, { origin = WEB as string | null, ip = '203.0.113.1', method = 'POST', body = undefined as string | undefined, query = '' } = {}) {
  const headers = new Headers()
  if (origin !== null) headers.set('origin', origin)
  return auth.session(new Request(`${WEB}/api/session${query}`, { method, headers, body }), { clientIp: ip })
}

/** Whether the chat gate lets this token through. */
async function accepts(auth: Auth, token: string, origin = WEB) {
  let reached = false
  await auth.guard(
    new Request(`${WEB}/api/chat`, { method: 'POST', headers: { origin, authorization: `Bearer ${token}` } }),
    { clientIp: '203.0.113.50' },
    async () => {
      reached = true
      return new Response('ok')
    },
  )
  return reached
}

/** The subject inside a token (format in session-tokens.ts). */
const subjectOf = (token: string) => (JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString()) as { sub: string }).sub

async function tokenFrom(res: Response) {
  assert.equal(res.status, 200)
  return (await res.json()) as { token: string; expiresInSeconds: number }
}

/** Asserts a refusal that carries no token. */
async function assertRefused(res: Response, status: number) {
  assert.equal(res.status, status)
  assert.doesNotMatch(await res.text(), /"token"/)
}

describe('session endpoint', () => {
  it('issues a token the chat gate accepts, uncached, with CORS headers', async () => {
    const { auth } = setup()
    const res = await ask(auth)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    assert.equal(res.headers.get('access-control-allow-origin'), WEB)
    assert.match(res.headers.get('content-type') ?? '', /^application\/json/)
    const { token, expiresInSeconds } = await tokenFrom(res)
    assert.ok(Number.isInteger(expiresInSeconds) && expiresInSeconds > 60 && expiresInSeconds <= 3600, `lifetime ${expiresInSeconds}`)
    assert.equal(await accepts(auth, token), true)
  })

  it('reports the real lifetime of the token', async () => {
    const { auth, clock } = setup()
    const { token, expiresInSeconds } = await tokenFrom(await ask(auth))
    clock.t += (expiresInSeconds - 1) * 1000
    assert.equal(await accepts(auth, token), true)
    clock.t += 2000
    assert.equal(await accepts(auth, token), false)
  })

  it('picks a new random subject itself and ignores any the caller sends', async () => {
    const { auth } = setup()
    const a = await tokenFrom(await ask(auth, { body: JSON.stringify({ subject: 'victim', sub: 'victim' }), query: '?subject=victim&sub=victim' }))
    const b = await tokenFrom(await ask(auth))
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    assert.match(subjectOf(a.token), uuid)
    assert.match(subjectOf(b.token), uuid)
    assert.notEqual(subjectOf(a.token), subjectOf(b.token))
  })

  it('refuses a disallowed or missing Origin with 403', async () => {
    const { auth } = setup()
    for (const origin of ['https://evil.example', 'http://localhost:5173', 'null', null]) {
      const res = await ask(auth, { origin })
      assert.equal(res.headers.get('access-control-allow-origin'), null)
      await assertRefused(res, 403)
    }
  })

  it('serves the Capacitor origins and ALLOWED_ORIGINS', async () => {
    const { auth } = setup({ ALLOWED_ORIGINS: 'https://a.example' })
    for (const origin of ['capacitor://localhost', 'https://localhost', 'https://a.example', WEB]) {
      const res = await ask(auth, { origin })
      assert.equal(res.headers.get('access-control-allow-origin'), origin)
      await tokenFrom(res)
    }
  })

  it('answers a preflight: 204 for an allowed origin, 403 otherwise', async () => {
    const { auth } = setup()
    const ok = await ask(auth, { method: 'OPTIONS' })
    assert.equal(ok.status, 204)
    assert.equal(ok.headers.get('access-control-allow-origin'), WEB)
    await assertRefused(await ask(auth, { method: 'OPTIONS', origin: 'https://evil.example' }), 403)
  })

  it('refuses the 11th call in a minute from one IP with 429 and Retry-After', async () => {
    assert.equal(SESSION_REQUESTS_PER_MINUTE, 10)
    const { auth, clock } = setup()
    for (let i = 0; i < 10; i++) await tokenFrom(await ask(auth))
    const res = await ask(auth)
    assert.match(res.headers.get('retry-after') ?? '', /^[1-9]\d*$/)
    assert.equal(res.headers.get('access-control-allow-origin'), WEB)
    await assertRefused(res, 429)
    await tokenFrom(await ask(auth, { ip: '203.0.113.2' }))
    clock.t += MINUTE
    await tokenFrom(await ask(auth))
  })

  it('does not count preflights against the limit', async () => {
    const { auth } = setup()
    for (let i = 0; i < 15; i++) await ask(auth, { method: 'OPTIONS' })
    await tokenFrom(await ask(auth))
  })

  it('has its own limit, separate from the chat limit', async () => {
    const { auth } = setup({ CHAT_REQUESTS_PER_MINUTE: '1' })
    const ip = '203.0.113.50' // the address `accepts` uses
    const { token } = await tokenFrom(await ask(auth, { ip }))
    await tokenFrom(await ask(auth, { ip }))
    assert.equal(await accepts(auth, token), true)
  })

  it('refuses to issue tokens when the daily cap is 0', async () => {
    const { auth } = setup({ DAILY_REQUEST_CAP: '0' })
    const res = await ask(auth)
    assert.equal(res.headers.get('access-control-allow-origin'), WEB)
    await assertRefused(res, 503)
  })
})

describe('session endpoint: configuration', () => {
  it('answers 503 "server not configured" in production without SESSION_SECRET', async () => {
    const { auth, logged } = setup({ SESSION_SECRET: undefined })
    const res = await ask(auth)
    assert.equal(res.status, 503)
    assert.match(await res.text(), /server not configured/i)
    assert.ok(logged.error.some((line) => line.includes('SESSION_SECRET')))
  })

  it('answers 503 with a short SESSION_SECRET', async () => {
    const { auth } = setup({ SESSION_SECRET: 'x'.repeat(31) })
    await assertRefused(await ask(auth), 503)
  })

  it('uses a random per-process secret in development, with one warning', async () => {
    const env = { NODE_ENV: 'development', SESSION_SECRET: undefined }
    const a = setup(env)
    const b = setup(env)
    const { token } = await tokenFrom(await ask(a.auth))
    await tokenFrom(await ask(a.auth))
    assert.equal(a.logged.warn.length, 1)
    assert.match(a.logged.warn[0], /SESSION_SECRET/)
    assert.equal(await accepts(a.auth, token), true)
    assert.equal(await accepts(b.auth, token), false)
  })

  it('allows the localhost dev origins only in development', async () => {
    const dev = setup({ NODE_ENV: 'development', PUBLIC_ORIGIN: undefined })
    for (const origin of ['http://localhost:5173', 'http://localhost:5199', 'http://localhost:3000']) {
      await tokenFrom(await ask(dev.auth, { origin }))
    }
    const prod = setup({ PUBLIC_ORIGIN: undefined })
    await assertRefused(await ask(prod.auth, { origin: 'http://localhost:3000' }), 403)
  })

  it('getAuth returns one instance per process', () => {
    process.env.SESSION_SECRET ||= SECRET
    assert.equal(getAuth(), getAuth())
  })
})
