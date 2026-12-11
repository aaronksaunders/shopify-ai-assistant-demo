// npm run test:unit
// The gate in front of /api/chat: a rejected request must never reach `next` (the model call).
// Offline; the clock is injected.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createChatGuard, type ChatGuardOptions, type Rejection } from './chat-guard'
import { CAPACITOR_ORIGINS } from './cors'
import { createSessionTokens } from './session-tokens'

const URL_ = 'https://demo.example/api/chat'
const APP = 'capacitor://localhost'
const MINUTE = 60_000
const DAY = 86_400_000

interface Call {
  /** Value of `Authorization: Bearer <user>`; the fake authorize uses it as the subject. null = no header. */
  user?: string | null
  ip?: string
  origin?: string | null
  method?: string
  /** False for a request that is turned down before a chat starts (a bad body). */
  starts?: boolean
}

/** A guard with a fake clock and fake authorize that records what it let through. */
function setup(overrides: Partial<ChatGuardOptions> = {}) {
  const clock = { t: 1_000_000_000_000 }
  const authorized: string[] = []
  const reached: string[] = []
  const guard = createChatGuard({
    authorize: async (request) => {
      const user = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? null
      authorized.push(user ?? '')
      return user && user !== 'bad' ? { subject: user } : null
    },
    allowedOrigins: [...CAPACITOR_ORIGINS],
    requestsPerMinute: 100,
    dailyRequestCap: 1_000,
    now: () => clock.t,
    ...overrides,
  })
  const call = ({ user = 'alice', ip = '203.0.113.1', origin = APP, method = 'POST', starts = true }: Call = {}) => {
    const headers = new Headers()
    if (user !== null) headers.set('authorization', `Bearer ${user}`)
    if (origin !== null) headers.set('origin', origin)
    return guard(new Request(URL_, { method, headers }), { clientIp: ip }, async (subject, startChat) => {
      if (!starts) return new Response('bad body')
      const refused = startChat()
      if (refused) return refused
      reached.push(subject)
      return new Response('model reply', { headers: { 'content-type': 'text/event-stream' } })
    })
  }
  return { clock, authorized, reached, call }
}

describe('createChatGuard: configuration', () => {
  it('rejects limits that would silently disable the gate', () => {
    assert.doesNotThrow(() => setup())
    for (const requestsPerMinute of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => setup({ requestsPerMinute }), `requestsPerMinute ${requestsPerMinute}`)
    }
    for (const dailyRequestCap of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => setup({ dailyRequestCap }), `dailyRequestCap ${dailyRequestCap}`)
    }
  })
  it('rejects a wildcard origin', () => {
    assert.doesNotThrow(() => setup())
    assert.throws(() => setup({ allowedOrigins: ['*'] }))
  })
})

describe('createChatGuard: accepted requests', () => {
  it('passes the subject to next and returns its response with CORS headers added', async () => {
    const g = setup()
    const res = await g.call()
    assert.deepEqual(g.reached, ['alice'])
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'text/event-stream')
    assert.equal(res.headers.get('access-control-allow-origin'), APP)
    assert.match(res.headers.get('vary') ?? '', /origin/i)
    assert.equal(await res.text(), 'model reply')
  })
  it('accepts the web page once its origin is in the allowlist', async () => {
    const g = setup({ allowedOrigins: [...CAPACITOR_ORIGINS, 'https://demo.example'] })
    const res = await g.call({ origin: 'https://demo.example' })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('access-control-allow-origin'), 'https://demo.example')
    assert.deepEqual(g.reached, ['alice'])
  })
  it('lets the app read Retry-After and WWW-Authenticate, on replies and rejections', async () => {
    const g = setup({ requestsPerMinute: 2 })
    const responses = [await g.call(), await g.call({ user: 'bad' }), await g.call()]
    assert.deepEqual(
      responses.map((r) => r.status),
      [200, 401, 429],
    )
    for (const r of responses) {
      assert.equal(r.headers.get('access-control-expose-headers'), 'Retry-After, WWW-Authenticate', String(r.status))
    }
  })
  it('lets a request with no Origin header (native HTTP, curl) through to auth', async () => {
    const g = setup()
    assert.equal((await g.call({ origin: null })).status, 200)
    assert.equal((await g.call({ origin: null, user: null })).status, 401)
    assert.deepEqual(g.reached, ['alice'])
  })
})

describe('createChatGuard: preflight', () => {
  it('answers an allowed preflight without auth, a model call or using any quota', async () => {
    const g = setup({ requestsPerMinute: 1, dailyRequestCap: 1 })
    for (let i = 0; i < 5; i++) {
      const res = await g.call({ method: 'OPTIONS', user: null })
      assert.equal(res.status, 204)
      assert.equal(res.headers.get('access-control-allow-origin'), APP)
    }
    assert.deepEqual(g.authorized, [])
    assert.deepEqual(g.reached, [])
    assert.equal((await g.call()).status, 200, 'quota is untouched')
  })
  it('refuses a preflight from a disallowed origin', async () => {
    const g = setup()
    const res = await g.call({ method: 'OPTIONS', origin: 'https://evil.example', user: null })
    assert.equal(res.status, 403)
    assert.equal(res.headers.get('access-control-allow-origin'), null)
    assert.deepEqual(g.reached, [])
  })
})

describe('createChatGuard: origin', () => {
  it("rejects the request URL's own origin unless it is in the allowlist", async () => {
    // request.url is built from the Host header, which the caller controls.
    const g = setup()
    const res = await g.call({ origin: new URL(URL_).origin })
    assert.equal(res.status, 403)
    assert.equal(res.headers.get('access-control-allow-origin'), null)
    assert.deepEqual(g.authorized, [])
    assert.deepEqual(g.reached, [])
  })
  it('rejects a disallowed origin with 403 before authorizing, even with a valid token', async () => {
    const g = setup()
    for (const origin of ['https://evil.example', 'https://localhost:8100', 'null', 'https://demo.example.evil.example']) {
      const res = await g.call({ origin })
      assert.equal(res.status, 403, origin)
      assert.equal(res.headers.get('access-control-allow-origin'), null, origin)
    }
    assert.deepEqual(g.authorized, [])
    assert.deepEqual(g.reached, [])
  })
  it('does not count disallowed origins against any limit', async () => {
    const g = setup({ requestsPerMinute: 1, dailyRequestCap: 1 })
    for (let i = 0; i < 5; i++) await g.call({ origin: 'https://evil.example' })
    assert.equal((await g.call()).status, 200)
  })
})

describe('createChatGuard: authorization', () => {
  it('rejects a missing or bad token with 401 and a Bearer challenge', async () => {
    const g = setup()
    for (const user of [null, 'bad']) {
      const res = await g.call({ user })
      assert.equal(res.status, 401, String(user))
      assert.match(res.headers.get('www-authenticate') ?? '', /^Bearer/)
      assert.match(res.headers.get('content-type') ?? '', /^text\/plain/)
      assert.equal(res.headers.get('access-control-allow-origin'), APP, 'the app can read the error')
      assert.ok((await res.text()).length > 0)
    }
    assert.deepEqual(g.reached, [])
  })
  it('fails closed with 401 when authorize throws', async () => {
    const g = setup({
      authorize: async () => {
        throw new Error('key store down: /srv/secret/path')
      },
    })
    const res = await g.call()
    assert.equal(res.status, 401)
    assert.doesNotMatch(await res.text(), /secret|key store/, 'internal errors are not leaked')
    assert.deepEqual(g.reached, [])
  })
  it('works with real session tokens: valid passes; tampered, wrong-secret and expired do not', async () => {
    const clock = { t: 1_000_000_000_000 }
    const now = () => clock.t
    const tokens = createSessionTokens({ secret: 's'.repeat(32), ttlSeconds: 60, now })
    const other = createSessionTokens({ secret: 'o'.repeat(32), ttlSeconds: 60, now })
    const g = setup({ authorize: tokens.authorize, now })
    const good = await tokens.issue('visitor-1')
    const tampered = (good.startsWith('A') ? 'B' : 'A') + good.slice(1)

    assert.equal((await g.call({ user: good })).status, 200)
    assert.equal((await g.call({ user: tampered })).status, 401)
    assert.equal((await g.call({ user: await other.issue('visitor-1') })).status, 401)
    clock.t += 60_000
    assert.equal((await g.call({ user: good })).status, 401)
    assert.deepEqual(g.reached, ['visitor-1'])
  })
})

describe('createChatGuard: per-IP rate limit', () => {
  it('returns 429 with Retry-After once an IP passes the limit, and recovers next window', async () => {
    const g = setup({ requestsPerMinute: 2 })
    assert.equal((await g.call({ user: 'a' })).status, 200)
    assert.equal((await g.call({ user: 'b' })).status, 200)
    g.clock.t += 15_000
    const res = await g.call({ user: 'c' })
    assert.equal(res.status, 429)
    assert.equal(res.headers.get('retry-after'), '45')
    assert.equal(res.headers.get('access-control-allow-origin'), APP)
    assert.equal((await g.call({ user: 'c', ip: '203.0.113.2' })).status, 200, 'another IP is unaffected')
    g.clock.t += 45_000
    assert.equal((await g.call({ user: 'c' })).status, 200)
    assert.deepEqual(g.reached, ['a', 'b', 'c', 'c'])
  })
  it('counts failed logins and stops calling authorize once the IP is limited', async () => {
    const g = setup({ requestsPerMinute: 3 })
    for (let i = 0; i < 3; i++) assert.equal((await g.call({ user: 'bad' })).status, 401)
    assert.equal((await g.call({ user: 'bad' })).status, 429)
    assert.equal((await g.call({ user: 'alice' })).status, 429)
    assert.equal(g.authorized.length, 3)
    assert.deepEqual(g.reached, [])
  })
})

describe('createChatGuard: per-subject rate limit', () => {
  it('limits one subject across many IPs without affecting other subjects', async () => {
    const g = setup({ requestsPerMinute: 2 })
    assert.equal((await g.call({ ip: '198.51.100.1' })).status, 200)
    assert.equal((await g.call({ ip: '198.51.100.2' })).status, 200)
    const res = await g.call({ ip: '198.51.100.3' })
    assert.equal(res.status, 429)
    assert.equal(res.headers.get('retry-after'), '60')
    assert.equal((await g.call({ user: 'bob', ip: '198.51.100.4' })).status, 200)
    g.clock.t += MINUTE
    assert.equal((await g.call({ ip: '198.51.100.5' })).status, 200)
    assert.deepEqual(g.reached, ['alice', 'alice', 'bob', 'alice'])
  })
  it('keeps subject and IP counters apart, even when a subject looks like an IP', async () => {
    const g = setup({ requestsPerMinute: 1 })
    assert.equal((await g.call({ user: 'x', ip: '198.51.100.1' })).status, 200)
    assert.equal((await g.call({ user: '198.51.100.1', ip: '198.51.100.2' })).status, 200)
  })
})

describe('createChatGuard: global daily cap', () => {
  const someone = (i: number) => ({ user: `user-${i}`, ip: `198.51.100.${i}` })

  it('returns 503 for everyone once the cap is spent, then resets after 24 hours', async () => {
    const g = setup({ dailyRequestCap: 3 })
    for (let i = 1; i <= 3; i++) assert.equal((await g.call(someone(i))).status, 200)
    const res = await g.call(someone(4))
    assert.equal(res.status, 503)
    assert.equal(res.headers.get('retry-after'), String(DAY / 1000))
    assert.equal(res.headers.get('access-control-allow-origin'), APP)

    g.clock.t += DAY - 1
    const stillCapped = await g.call(someone(5))
    assert.equal(stillCapped.status, 503)
    assert.equal(stillCapped.headers.get('retry-after'), '1')

    g.clock.t += 1
    for (let i = 6; i <= 8; i++) assert.equal((await g.call(someone(i))).status, 200)
    assert.equal((await g.call(someone(9))).status, 503, 'the new window is capped too')
    assert.deepEqual(g.reached, ['user-1', 'user-2', 'user-3', 'user-6', 'user-7', 'user-8'])
  })
  it('is not spent by unauthenticated requests', async () => {
    const g = setup({ dailyRequestCap: 1 })
    for (let i = 1; i <= 5; i++) assert.equal((await g.call({ ...someone(i), user: 'bad' })).status, 401)
    assert.equal((await g.call(someone(6))).status, 200)
  })
  it('is not spent by rate-limited requests', async () => {
    const g = setup({ requestsPerMinute: 1, dailyRequestCap: 2 })
    assert.equal((await g.call(someone(1))).status, 200)
    for (let i = 0; i < 5; i++) assert.equal((await g.call(someone(1))).status, 429, 'IP and subject limited')
    for (let i = 2; i <= 6; i++) {
      assert.equal((await g.call({ user: 'user-1', ip: someone(i).ip })).status, 429, 'subject limited')
    }
    assert.equal((await g.call(someone(7))).status, 200)
  })
  it('is spent only when a chat starts', async () => {
    const g = setup({ dailyRequestCap: 1 })
    for (let i = 1; i <= 5; i++) assert.equal((await g.call({ ...someone(i), starts: false })).status, 200)
    assert.equal((await g.call(someone(6))).status, 200)
    assert.equal((await g.call(someone(7))).status, 503)
  })
  it('holds when several requests pass the gate before any of them starts', async () => {
    const waiting: Array<() => Response | null> = []
    const guard = createChatGuard({
      authorize: async () => ({ subject: 'alice' }),
      allowedOrigins: [...CAPACITOR_ORIGINS],
      requestsPerMinute: 100,
      dailyRequestCap: 1,
    })
    for (let i = 0; i < 2; i++) {
      await guard(new Request(URL_, { method: 'POST' }), { clientIp: '203.0.113.1' }, async (_subject, startChat) => {
        waiting.push(startChat)
        return new Response('')
      })
    }
    assert.equal(waiting[0](), null)
    assert.equal(waiting[1]()?.status, 503)
  })
  it('blocks every request when the cap is 0', async () => {
    const g = setup({ dailyRequestCap: 0 })
    assert.equal((await g.call()).status, 503)
    g.clock.t += DAY
    assert.equal((await g.call()).status, 503)
    assert.deepEqual(g.reached, [])
  })
})

describe('createChatGuard: daily quota per caller', () => {
  it('stops one IP, whatever its sessions, without touching anyone else', async () => {
    const g = setup({ dailyRequestsPerIp: 2, dailyRequestCap: 3 })
    assert.equal((await g.call({ user: 'a' })).status, 200)
    assert.equal((await g.call({ user: 'b' })).status, 200)
    for (const user of ['c', 'd', 'e']) {
      const res = await g.call({ user })
      assert.equal(res.status, 429)
      assert.equal(res.headers.get('retry-after'), String(DAY / 1000))
      assert.match(await res.text(), /tomorrow/i)
    }
    assert.equal((await g.call({ user: 'f', ip: '198.51.100.9' })).status, 200, 'the shared cap was not spent')
    g.clock.t += DAY
    assert.equal((await g.call({ user: 'a' })).status, 200)
  })
  it('stops one session, whatever its IP', async () => {
    const g = setup({ dailyRequestsPerSubject: 2 })
    assert.equal((await g.call({ ip: '198.51.100.1' })).status, 200)
    assert.equal((await g.call({ ip: '198.51.100.2' })).status, 200)
    assert.equal((await g.call({ ip: '198.51.100.3' })).status, 429)
    assert.equal((await g.call({ user: 'bob', ip: '198.51.100.3' })).status, 200)
  })
  it('is spent only when a chat starts', async () => {
    const g = setup({ dailyRequestsPerIp: 1, dailyRequestsPerSubject: 1 })
    for (let i = 0; i < 5; i++) await g.call({ starts: false })
    assert.equal((await g.call()).status, 200)
  })
  it('rejects a limit that would silently disable it', () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      assert.throws(() => setup({ dailyRequestsPerIp: bad }), `per IP ${bad}`)
      assert.throws(() => setup({ dailyRequestsPerSubject: bad }), `per subject ${bad}`)
    }
  })
})

describe('createChatGuard: renderRejection', () => {
  it('lets the caller render every kind of rejection, with the details it needs', async () => {
    const seen: Rejection[] = []
    const g = setup({
      requestsPerMinute: 2,
      dailyRequestCap: 1,
      renderRejection: (r) => {
        seen.push(r)
        return new Response(`custom ${r.reason}`, { status: 200, headers: r.headers })
      },
    })
    await g.call({ origin: 'https://evil.example' })
    await g.call({ user: 'bad', ip: '198.51.100.1' })
    await g.call({ user: 'a', ip: '198.51.100.2' }) // accepted: spends the daily cap
    await g.call({ user: 'b', ip: '198.51.100.3' }) // daily cap
    await g.call({ user: 'c', ip: '198.51.100.2' }) // daily cap; second hit for this IP
    const res = await g.call({ user: 'd', ip: '198.51.100.2' }) // IP limited

    assert.deepEqual(
      seen.map((r) => [r.reason, r.status]),
      [
        ['origin', 403],
        ['unauthorized', 401],
        ['daily_cap', 503],
        ['daily_cap', 503],
        ['rate_limited', 429],
      ],
    )
    for (const r of seen) assert.ok(r.message.length > 0, r.reason)
    assert.equal(seen[0].headers.get('access-control-allow-origin'), null)
    assert.equal(seen[1].headers.get('access-control-allow-origin'), APP)
    assert.equal(seen[1].retryAfterSeconds, undefined)
    assert.equal(seen[2].retryAfterSeconds, DAY / 1000)
    assert.equal(seen[4].retryAfterSeconds, 60)
    assert.equal(await res.text(), 'custom rate_limited')
    assert.deepEqual(g.reached, ['a'])
  })
})

describe('createChatGuard: IPv6 daily quota', () => {
  it('counts every /64 of one /48 together for the day', async () => {
    const g = setup({ dailyRequestsPerIp: 2 })
    assert.equal(await (await g.call({ user: 'a', ip: '2001:db8:1:1::/64' })).text(), 'model reply')
    assert.equal(await (await g.call({ user: 'b', ip: '2001:db8:1:2::/64' })).text(), 'model reply')
    assert.equal((await g.call({ user: 'c', ip: '2001:db8:1:3::/64' })).status, 429)
    assert.equal((await g.call({ user: 'd', ip: '2001:db8:2:1::/64' })).status, 200)
  })

  it('keeps the per-minute limit per /64', async () => {
    const g = setup({ requestsPerMinute: 1 })
    assert.equal((await g.call({ user: 'a', ip: '2001:db8:1:1::/64' })).status, 200)
    assert.equal((await g.call({ user: 'b', ip: '2001:db8:1:2::/64' })).status, 200)
  })
})
